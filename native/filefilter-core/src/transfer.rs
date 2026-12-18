use std::ffi::CString;
use std::fs::{self, DirBuilder, Metadata, OpenOptions};
use std::io::{self, Read};
use std::os::unix::{
    ffi::OsStrExt,
    fs::{DirBuilderExt, MetadataExt, OpenOptionsExt},
};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use futures::executor::block_on;
use napi::{Env, Error, Result, bindgen_prelude::Object};
use napi_derive::napi;
use sha2::{Digest, Sha256};

use crate::fingerprint::{
    Fingerprint, Guards, absolute_path, check_directory, snapshot, system_error,
};
use crate::storage::sync_directory;
use crate::worker::{self, Host};

fn rename(source: &Path, destination: &Path) -> io::Result<()> {
    let source = CString::new(source.as_os_str().as_bytes())?;
    let destination = CString::new(destination.as_os_str().as_bytes())?;
    // A single kernel operation checks for conflicts and publishes the destination.
    let result =
        unsafe { libc::renamex_np(source.as_ptr(), destination.as_ptr(), libc::RENAME_EXCL) };
    if result == 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

fn hash_contents(
    path: &Path,
    relative: &Path,
    durable: bool,
    digest: &mut Sha256,
    buffer: &mut [u8],
) -> io::Result<()> {
    let metadata = fs::symlink_metadata(path)?;
    let name = relative.as_os_str().as_bytes();
    digest.update((name.len() as u64).to_le_bytes());
    digest.update(name);

    if metadata.is_dir() {
        digest.update(b"d");
        let mut children = fs::read_dir(path)?.collect::<io::Result<Vec<_>>>()?;
        children.sort_unstable_by_key(|child| child.file_name());
        for child in children {
            hash_contents(
                &child.path(),
                &relative.join(child.file_name()),
                durable,
                digest,
                buffer,
            )?;
        }
        if durable {
            sync_directory(path)?;
        }
    } else if metadata.is_file() {
        let mut file = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(path)?;
        let opened = file.metadata()?;
        if !opened.is_file() {
            return Err(io::Error::from_raw_os_error(libc::EINVAL));
        }
        digest.update(b"f");
        digest.update(opened.len().to_le_bytes());
        let mut content = Sha256::new();
        loop {
            let len = file.read(buffer)?;
            if len == 0 {
                break;
            }
            content.update(&buffer[..len]);
        }
        digest.update(content.finalize());
        if durable {
            file.sync_all()?;
        }
    } else {
        return Err(io::Error::from_raw_os_error(libc::EINVAL));
    }
    Ok(())
}

fn digest(path: &Path, durable: bool) -> Result<[u8; 32]> {
    let mut digest = Sha256::new();
    let mut buffer = vec![0; 128 * 1024];
    hash_contents(path, Path::new(""), durable, &mut digest, &mut buffer).map_err(|err| {
        if matches!(err.raw_os_error(), Some(libc::EINVAL | libc::ELOOP)) {
            Error::from_reason("UNSAFE_TYPE")
        } else {
            system_error(err)
        }
    })?;
    Ok(digest.finalize().into())
}

#[napi(object)]
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MoveRequest {
    pub src: String,
    pub dst: String,
    pub from: Fingerprint,
    pub parent: Option<String>,
    pub parent_inode: Option<String>,
    pub parent_dev: Option<f64>,
    pub cross_volume: Option<bool>,
}

#[napi(object, object_from_js = false)]
#[derive(Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MovePatch {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tmp: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tmp_device: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tmp_inode: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub candidate: Option<Fingerprint>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub placed: Option<Fingerprint>,
}

#[napi(object, object_from_js = false)]
pub struct MoveEffect {
    pub journal: Option<MovePatch>,
    pub trash: Option<String>,
}

type MoveHost = Host<MoveEffect, bool>;

#[derive(Clone, Copy, PartialEq, Eq)]
struct Identity {
    device: u64,
    inode: u64,
}

impl Identity {
    fn of(metadata: &Metadata) -> Self {
        Self {
            device: metadata.dev(),
            inode: metadata.ino(),
        }
    }

    fn at(path: &Path) -> io::Result<Self> {
        Ok(Self::of(&fs::symlink_metadata(path)?))
    }
}

fn valid_path(value: &str) -> Result<&Path> {
    absolute_path(value).ok_or_else(|| Error::from_reason("UNSAFE_PATH"))
}

fn require_match(path: &Path, signature: &str, guards: &Guards) -> Result<()> {
    if snapshot(path, guards)?.sig != signature {
        return Err(Error::from_reason("FILE_CHANGED"));
    }
    Ok(())
}

fn ensure_unoccupied(path: &Path) -> Result<()> {
    match fs::symlink_metadata(path) {
        Ok(_) => Err(Error::from_reason("TARGET_OCCUPIED")),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(system_error(error)),
    }
}

struct Target<'a> {
    dir: &'a Path,
    identity: Identity,
    request: &'a MoveRequest,
    guards: &'a Guards,
    cross_volume: bool,
}

impl Target<'_> {
    fn verify(&self) -> Result<()> {
        check_directory(self.dir, self.guards)?;
        if Identity::at(self.dir).ok() != Some(self.identity)
            || self
                .request
                .cross_volume
                .is_some_and(|cross| cross != self.cross_volume)
        {
            return Err(Error::from_reason("TARGET_CHANGED"));
        }
        if let Some(parent) = &self.request.parent {
            let parent = if parent == "/" {
                Path::new("/")
            } else {
                valid_path(parent)?
            };
            if !self.dir.starts_with(parent) {
                return Err(Error::from_reason("TARGET_CHANGED"));
            }
            let identity =
                Identity::at(parent).map_err(|_| Error::from_reason("TARGET_CHANGED"))?;
            let inode = ryu_js::Buffer::new()
                .format_finite(identity.inode as f64)
                .to_owned();
            if self.request.parent_inode.as_deref() != Some(&inode)
                || self.request.parent_dev != Some(identity.device as f64)
            {
                return Err(Error::from_reason("TARGET_CHANGED"));
            }
        }
        Ok(())
    }
}

struct Staging<'a> {
    path: PathBuf,
    identity: Identity,
    target: &'a Target<'a>,
}

impl<'a> Staging<'a> {
    fn create(path: PathBuf, target: &'a Target<'a>) -> Result<Self> {
        target.verify()?;
        DirBuilder::new()
            .mode(0o700)
            .create(&path)
            .map_err(system_error)?;
        let identity = Identity::at(&path).map_err(system_error)?;
        Ok(Self {
            path,
            identity,
            target,
        })
    }
}

impl Staging<'_> {
    fn verify(&self) -> Result<()> {
        self.target.verify()?;
        if Identity::at(&self.path).ok() != Some(self.identity) {
            return Err(Error::from_reason("COPY_MISMATCH"));
        }
        Ok(())
    }
}

impl Drop for Staging<'_> {
    fn drop(&mut self) {
        if self.verify().is_ok() {
            let _ = fs::remove_dir_all(&self.path);
        }
    }
}

fn persist(host: &mut impl FnMut(MoveEffect) -> Result<()>, journal: MovePatch) -> Result<()> {
    host(MoveEffect {
        journal: Some(journal),
        trash: None,
    })
}

fn same_volume_publish(source: &Path, destination: &Path) -> Result<()> {
    rename(source, destination).map_err(|error| match error.raw_os_error() {
        Some(libc::EEXIST) => Error::from_reason("TARGET_OCCUPIED"),
        Some(libc::ENOTSUP) => Error::from_reason("UNSUPPORTED_VOLUME"),
        _ => system_error(error),
    })
}

fn staging_nonce() -> String {
    use std::fmt::Write;
    let mut bytes = [0u8; 16];
    // Darwin's arc4random uses the system random generator.
    unsafe { libc::arc4random_buf(bytes.as_mut_ptr().cast(), bytes.len()) };
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let mut value = String::with_capacity(36);
    for (index, byte) in bytes.into_iter().enumerate() {
        if matches!(index, 4 | 6 | 8 | 10) {
            value.push('-');
        }
        let _ = write!(value, "{byte:02x}");
    }
    value
}

pub(crate) fn transfer(
    request: &MoveRequest,
    guards: &Guards,
    trash_available: bool,
    mut host: impl FnMut(MoveEffect) -> Result<()>,
) -> Result<Fingerprint> {
    let source = valid_path(&request.src)?;
    let destination = valid_path(&request.dst)?;
    let source_dir = source.parent().expect("valid path has parent");
    let target_dir = destination.parent().expect("valid path has parent");
    if destination == source || target_dir.starts_with(source) {
        return Err(Error::from_reason("SAME_DESTINATION"));
    }
    check_directory(source_dir, guards)?;
    check_directory(target_dir, guards)?;
    require_match(source, &request.from.sig, guards)?;
    ensure_unoccupied(destination)?;
    fs::create_dir_all(target_dir).map_err(system_error)?;
    check_directory(target_dir, guards)?;
    let target_identity = Identity::at(target_dir).map_err(system_error)?;
    let target = Target {
        dir: target_dir,
        identity: target_identity,
        request,
        guards,
        cross_volume: target_identity.device as f64 != request.from.dev,
    };
    target.verify()?;

    let staging = if target.cross_volume {
        if !trash_available {
            return Err(Error::from_reason("TRASH_UNAVAILABLE"));
        }
        let temporary = target_dir.join(format!(".ff-transfer-{}", staging_nonce()));
        let stage = Staging::create(temporary, &target)?;
        persist(
            &mut host,
            MovePatch {
                tmp: Some(stage.path.to_string_lossy().into_owned()),
                tmp_device: Some(stage.identity.device.to_string()),
                tmp_inode: Some(stage.identity.inode.to_string()),
                ..Default::default()
            },
        )?;
        Some(stage)
    } else {
        None
    };
    let (candidate, incoming) = if let Some(stage) = &staging {
        stage.verify()?;
        let copy = stage
            .path
            .join(source.file_name().expect("valid path has name"));
        check_directory(source_dir, guards)?;
        require_match(source, &request.from.sig, guards)?;
        let status = Command::new("/usr/bin/ditto")
            .arg(source)
            .arg(&copy)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map_err(system_error)?;
        if !status.success() {
            return Err(Error::from_reason("COPY_FAILED"));
        }
        let candidate = snapshot(&copy, guards)?;
        if digest(source, false)? != digest(&copy, true)? {
            return Err(Error::from_reason("COPY_MISMATCH"));
        }
        (candidate, copy)
    } else {
        (snapshot(source, guards)?, source.to_path_buf())
    };
    let signature = candidate.sig.clone();
    persist(
        &mut host,
        MovePatch {
            candidate: Some(candidate),
            ..Default::default()
        },
    )?;

    // The host durably acknowledges the receipt before any path is published.
    check_directory(source_dir, guards)?;
    require_match(source, &request.from.sig, guards)?;
    if let Some(stage) = &staging {
        stage.verify()?;
        if snapshot(&incoming, guards)?.sig != signature {
            return Err(Error::from_reason("COPY_MISMATCH"));
        }
    } else {
        target.verify()?;
    }
    same_volume_publish(&incoming, destination)?;
    sync_directory(target_dir).map_err(system_error)?;
    let placed = snapshot(destination, guards)?;
    if placed.sig != signature {
        return Err(Error::from_reason("PLACED_CHANGED"));
    }
    persist(
        &mut host,
        MovePatch {
            placed: Some(placed.clone()),
            ..Default::default()
        },
    )?;
    if staging.is_some() {
        check_directory(source_dir, guards)?;
        require_match(source, &request.from.sig, guards)?;
        target.verify()?;
        if snapshot(destination, guards)?.sig != signature {
            return Err(Error::from_reason("PLACED_CHANGED"));
        }
        host(MoveEffect {
            journal: None,
            trash: Some(request.src.clone()),
        })?;
    }
    sync_directory(source_dir).map_err(system_error)?;
    Ok(placed)
}

#[napi]
pub fn execute_move<'env>(
    env: &'env Env,
    request: MoveRequest,
    guards: Guards,
    trash_available: bool,
    host: MoveHost,
) -> Result<Object<'env>> {
    worker::run(env, move || {
        transfer(&request, &guards, trash_available, |effect| {
            let accepted = block_on(async { host.call_async_catch(effect).await?.await })?;
            if !accepted {
                return Err(Error::from_reason("HOST_EFFECT_FAILED"));
            }
            Ok(())
        })
    })
}
