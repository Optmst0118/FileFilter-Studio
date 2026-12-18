use std::ffi::{CStr, CString, c_void};
use std::os::unix::ffi::OsStrExt;
use std::path::Path;
use std::ptr::{NonNull, null, null_mut};
use std::{mem, slice};

use libloading::Library;
use napi::{Error, Result};
use onnxruntime_sys::{
    ONNXTensorElementDataType as Element, ORT_API_VERSION, OrtAllocatorType, OrtApi, OrtApiBase,
    OrtEnv, OrtLoggingLevel, OrtMemType, OrtMemoryInfo, OrtSession, OrtStatus, OrtValue,
};

fn model_error(reason: impl std::fmt::Display) -> Error {
    Error::from_reason(format!("MODEL_FAILED: {reason}"))
}

struct Owned<T> {
    ptr: NonNull<T>,
    release: unsafe extern "C" fn(*mut T),
}

impl<T> Owned<T> {
    fn create(
        api: &OrtApi,
        release: Option<unsafe extern "C" fn(*mut T)>,
        build: impl FnOnce(*mut *mut T) -> *mut OrtStatus,
    ) -> Result<Self> {
        let release = release.ok_or_else(|| model_error("missing ONNX release function"))?;
        let mut ptr = null_mut();
        let status = build(&mut ptr);
        let object = NonNull::new(ptr).map(|ptr| Self { ptr, release });
        check(api, status)?;
        object.ok_or_else(|| model_error("empty ONNX object"))
    }

    fn as_ptr(&self) -> *mut T {
        self.ptr.as_ptr()
    }
}

impl<T> Drop for Owned<T> {
    fn drop(&mut self) {
        // Objects retain the release function from the same loaded runtime.
        unsafe { (self.release)(self.ptr.as_ptr()) };
    }
}

fn check(api: &OrtApi, status: *mut OrtStatus) -> Result<()> {
    if status.is_null() {
        return Ok(());
    }
    let reason = unsafe {
        let text = (api.GetErrorMessage.expect("ONNX API 8"))(status);
        let reason = if text.is_null() {
            String::from("ONNX operation failed")
        } else {
            CStr::from_ptr(text).to_string_lossy().into_owned()
        };
        (api.ReleaseStatus.expect("ONNX API 8"))(status);
        reason
    };
    Err(model_error(reason))
}

pub(crate) struct Session {
    session: Owned<OrtSession>,
    memory: Owned<OrtMemoryInfo>,
    _env: Owned<OrtEnv>,
    api: &'static OrtApi,
    _library: Library,
}

// Ownership is exclusive and the inference layer serializes calls. ONNX
// Runtime allows a session to run and be released on another thread.
unsafe impl Send for Session {}

impl Session {
    pub(crate) fn open(library: &Path, model: &Path) -> Result<Self> {
        let library = unsafe { Library::new(library) }.map_err(model_error)?;
        let api = unsafe {
            let base = library
                .get::<unsafe extern "C" fn() -> *const OrtApiBase>(b"OrtGetApiBase\0")
                .map_err(model_error)?()
            .as_ref()
            .ok_or_else(|| model_error("empty ONNX runtime"))?;
            base.GetApi.ok_or_else(|| model_error("missing ONNX API"))?(ORT_API_VERSION)
                .as_ref()
                .ok_or_else(|| model_error("incompatible ONNX API"))?
        };
        let env = Owned::create(api, api.ReleaseEnv, |out| unsafe {
            (api.CreateEnv.expect("ONNX API 8"))(
                OrtLoggingLevel::ORT_LOGGING_LEVEL_WARNING,
                c"FileFilter".as_ptr(),
                out,
            )
        })?;
        let options = Owned::create(api, api.ReleaseSessionOptions, |out| unsafe {
            (api.CreateSessionOptions.expect("ONNX API 8"))(out)
        })?;
        check(api, unsafe {
            (api.SetIntraOpNumThreads.expect("ONNX API 8"))(options.as_ptr(), 2)
        })?;
        let model = CString::new(model.as_os_str().as_bytes()).map_err(model_error)?;
        let session = Owned::create(api, api.ReleaseSession, |out| unsafe {
            (api.CreateSession.expect("ONNX API 8"))(
                env.as_ptr(),
                model.as_ptr(),
                options.as_ptr(),
                out,
            )
        })?;
        let memory = Owned::create(api, api.ReleaseMemoryInfo, |out| unsafe {
            (api.CreateCpuMemoryInfo.expect("ONNX API 8"))(
                OrtAllocatorType::OrtArenaAllocator,
                OrtMemType::OrtMemTypeDefault,
                out,
            )
        })?;
        Ok(Self {
            session,
            memory,
            _env: env,
            api,
            _library: library,
        })
    }

    fn input(&self, values: &mut [i64]) -> Result<Owned<OrtValue>> {
        let shape = [1_i64, values.len() as i64];
        Owned::create(self.api, self.api.ReleaseValue, |out| unsafe {
            (self.api.CreateTensorWithDataAsOrtValue.expect("ONNX API 8"))(
                self.memory.as_ptr(),
                values.as_mut_ptr().cast(),
                mem::size_of_val(values),
                shape.as_ptr(),
                shape.len(),
                Element::ONNX_TENSOR_ELEMENT_DATA_TYPE_INT64,
                out,
            )
        })
    }

    pub(crate) fn hidden_states(
        &mut self,
        ids: &mut [i64],
        mask: &mut [i64],
        types: &mut [i64],
        width: usize,
        pool: impl FnOnce(&[f32]) -> Vec<f64>,
    ) -> Result<Vec<f64>> {
        let length = ids.len();
        let inputs = [self.input(ids)?, self.input(mask)?, self.input(types)?];
        let pointers = inputs.each_ref().map(|input| input.as_ptr().cast_const());
        let names = [
            c"input_ids".as_ptr(),
            c"attention_mask".as_ptr(),
            c"token_type_ids".as_ptr(),
        ];
        let output_names = [c"last_hidden_state".as_ptr()];
        let output = Owned::create(self.api, self.api.ReleaseValue, |out| unsafe {
            (self.api.Run.expect("ONNX API 8"))(
                self.session.as_ptr(),
                null(),
                names.as_ptr(),
                pointers.as_ptr(),
                pointers.len(),
                output_names.as_ptr(),
                output_names.len(),
                out,
            )
        })?;
        let info = Owned::create(
            self.api,
            self.api.ReleaseTensorTypeAndShapeInfo,
            |out| unsafe {
                (self.api.GetTensorTypeAndShape.expect("ONNX API 8"))(output.as_ptr(), out)
            },
        )?;
        let mut dims = [0_i64; 3];
        let mut rank = 0;
        let mut ty = Element::ONNX_TENSOR_ELEMENT_DATA_TYPE_UNDEFINED;
        check(self.api, unsafe {
            (self.api.GetDimensionsCount.expect("ONNX API 8"))(info.as_ptr(), &mut rank)
        })?;
        if rank != dims.len() {
            return Err(model_error("unexpected tensor rank"));
        }
        check(self.api, unsafe {
            (self.api.GetDimensions.expect("ONNX API 8"))(
                info.as_ptr(),
                dims.as_mut_ptr(),
                dims.len(),
            )
        })?;
        check(self.api, unsafe {
            (self.api.GetTensorElementType.expect("ONNX API 8"))(info.as_ptr(), &mut ty)
        })?;
        if dims != [1, length as i64, width as i64]
            || ty != Element::ONNX_TENSOR_ELEMENT_DATA_TYPE_FLOAT
        {
            return Err(model_error("unexpected output tensor"));
        }
        let mut data: *mut c_void = null_mut();
        check(self.api, unsafe {
            (self.api.GetTensorMutableData.expect("ONNX API 8"))(output.as_ptr(), &mut data)
        })?;
        if data.is_null() {
            return Err(model_error("empty ONNX output"));
        }
        // API 8 promises a contiguous CPU buffer for the lifetime of this output.
        let hidden = unsafe { slice::from_raw_parts(data.cast::<f32>(), length * width) };
        Ok(pool(hidden))
    }
}
