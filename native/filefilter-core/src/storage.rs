use std::fs::{self, DirBuilder, File, OpenOptions};
use std::io::{self, Write};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use napi::bindgen_prelude::Buffer;
use napi_derive::napi;

static SEQUENCE: AtomicU64 = AtomicU64::new(0);

struct TemporaryFile(Option<PathBuf>);

impl Drop for TemporaryFile {
    fn drop(&mut self) {
        if let Some(path) = &self.0 {
            let _ = fs::remove_file(path);
        }
    }
}

fn open_temporary(dir: &Path) -> io::Result<(TemporaryFile, File)> {
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    for _ in 0..16 {
        let id = SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let temp = dir.join(format!(".ff-write-{}-{stamp:x}-{id:x}", std::process::id()));
        match OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&temp)
        {
            Ok(file) => return Ok((TemporaryFile(Some(temp)), file)),
            Err(err) if err.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(err) => return Err(err),
        }
    }
    Err(io::Error::from(io::ErrorKind::AlreadyExists))
}

pub(crate) fn sync_directory(dir: &Path) -> io::Result<()> {
    match File::open(dir).and_then(|file| file.sync_all()) {
        // Some network filesystems do not implement directory fsync.
        Err(err)
            if matches!(
                err.raw_os_error(),
                Some(libc::EINVAL | libc::ENOTSUP | libc::EBADF)
            ) =>
        {
            Ok(())
        }
        result => result,
    }
}

pub(crate) fn atomic_replace(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let dir = path
        .parent()
        .filter(|dir| !dir.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    DirBuilder::new().recursive(true).mode(0o700).create(dir)?;
    let (mut temporary, mut file) = open_temporary(dir)?;
    file.write_all(bytes)?;
    file.sync_all()?;
    drop(file);
    fs::rename(temporary.0.as_ref().expect("temporary path exists"), path)?;
    temporary.0 = None;
    sync_directory(dir)
}

fn errno(result: io::Result<()>) -> i32 {
    result
        .err()
        .map_or(0, |err| err.raw_os_error().unwrap_or(libc::EIO))
}

#[napi]
pub fn write_atomic(path: String, bytes: Buffer) -> i32 {
    errno(atomic_replace(Path::new(&path), &bytes))
}

#[napi]
pub fn sync_dir(path: String) -> i32 {
    errno(sync_directory(Path::new(&path)))
}
