use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};

use napi::{Env, Error, Result, Task, bindgen_prelude::AsyncTask};
use napi_derive::napi;

use crate::onnx::Session;
use crate::wordpiece::MiniLmTokenizer;

const MODEL: &str = "all-MiniLM-L6-v2";
const WIDTH: usize = 384;

struct Model {
    root: PathBuf,
    library: PathBuf,
    tokenizer: MiniLmTokenizer,
    session: Session,
}

impl Model {
    fn open(root: PathBuf, library: PathBuf) -> Result<Self> {
        let tokenizer = MiniLmTokenizer::load(&root.join(MODEL).join("tokenizer.json"))?;
        let file = root.join(MODEL).join("onnx/model_quantized.onnx");
        let session = Session::open(&library, &file)?;
        Ok(Self {
            root,
            library,
            tokenizer,
            session,
        })
    }

    fn embed(&mut self, text: String) -> Result<Vec<f64>> {
        let mut ids = self.tokenizer.encode(&text)?;
        let count = ids.len();
        let mut mask = vec![1; count];
        let mut types = vec![0; count];
        self.session
            .hidden_states(&mut ids, &mut mask, &mut types, WIDTH, |hidden| {
                pool(hidden, count)
            })
    }
}

fn pool(hidden: &[f32], count: usize) -> Vec<f64> {
    let mut sums = [0.0_f64; WIDTH];
    for token in hidden.chunks_exact(WIDTH) {
        for (sum, &value) in sums.iter_mut().zip(token) {
            *sum += f64::from(value);
        }
    }
    // Match the intermediate Float32Array rounds used by the previous pooling.
    let mean = sums.map(|sum| (sum / count as f64) as f32);
    let norm = mean
        .iter()
        .map(|&value| f64::from(value).powi(2))
        .sum::<f64>()
        .sqrt() as f32;
    mean.into_iter()
        .map(|value| f64::from(value / norm))
        .collect()
}

static MODEL_CACHE: OnceLock<Mutex<Option<Model>>> = OnceLock::new();

pub struct Embed {
    root: PathBuf,
    library: PathBuf,
    text: String,
}

impl Task for Embed {
    type Output = Vec<f64>;
    type JsValue = Vec<f64>;

    fn compute(&mut self) -> Result<Self::Output> {
        let mut cache = MODEL_CACHE
            .get_or_init(|| Mutex::new(None))
            .lock()
            .map_err(|_| Error::from_reason("MODEL_FAILED: inference worker stopped"))?;
        if cache
            .as_ref()
            .is_none_or(|model| model.root != self.root || model.library != self.library)
        {
            *cache = Some(Model::open(self.root.clone(), self.library.clone())?);
        }
        cache
            .as_mut()
            .expect("model loaded")
            .embed(std::mem::take(&mut self.text))
    }

    fn resolve(&mut self, _: Env, vector: Self::Output) -> Result<Self::JsValue> {
        Ok(vector)
    }
}

#[napi]
pub fn minilm_embed(root: String, library: String, text: String) -> AsyncTask<Embed> {
    AsyncTask::new(Embed {
        root: root.into(),
        library: library.into(),
        text,
    })
}
