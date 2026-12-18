use std::ffi::CString;
use std::fs::{self, Metadata};
use std::io;
use std::mem::MaybeUninit;
use std::os::unix::{ffi::OsStrExt, fs::MetadataExt};
use std::path::{Path, PathBuf};

use napi::{Error, Result};
use napi_derive::napi;
use sha2::{Digest, Sha256};

const PACKAGES: &[&str] = &[
    ".app",
    ".vst",
    ".vst3",
    ".component",
    ".bundle",
    ".framework",
    ".pkg",
    ".aaxplugin",
    ".photoslibrary",
    ".logicx",
    ".fcpbundle",
    ".band",
    ".lrdata",
    ".catalog",
];
const INCOMPLETE: &[&str] = &[
    ".download",
    ".crdownload",
    ".part",
    ".partial",
    ".opdownload",
    ".tmp",
];

#[napi(object)]
pub struct Guards {
    #[napi(js_name = "skip_suffix")]
    pub skip_suffix: Option<Vec<String>>,
    #[napi(js_name = "skip_ext")]
    pub skip_ext: Option<Vec<String>>,
}

#[napi(object)]
#[derive(Clone, serde::Serialize, serde::Deserialize)]
pub struct Fingerprint {
    pub dev: f64,
    pub ino: f64,
    pub dir: bool,
    pub sig: String,
    pub bytes: f64,
}

pub(crate) fn absolute_path(value: &str) -> Option<&Path> {
    let tail = value.strip_prefix('/')?;
    if tail.contains('\0') || tail.split('/').any(|part| matches!(part, "" | "." | "..")) {
        return None;
    }
    Some(Path::new(value))
}

pub(crate) fn system_error(err: io::Error) -> Error {
    let code = err.raw_os_error().unwrap_or(libc::EIO);
    if code == libc::ENOENT {
        Error::from_reason("MISSING")
    } else {
        Error::from_reason(format!("IO:{code}"))
    }
}

fn dataless(path: &Path) -> io::Result<bool> {
    const SF_DATALESS: u32 = 0x4000_0000; // Darwin sys/stat.h
    let name = CString::new(path.as_os_str().as_bytes())?;
    let mut result = MaybeUninit::<libc::stat>::uninit();
    if unsafe { libc::lstat(name.as_ptr(), result.as_mut_ptr()) } == 0 {
        Ok(unsafe { result.assume_init() }.st_flags & SF_DATALESS != 0)
    } else {
        Err(io::Error::last_os_error())
    }
}

#[napi]
pub fn is_dataless(file: String) -> Result<bool> {
    let path = absolute_path(&file).ok_or_else(|| Error::from_reason("UNSAFE_PATH"))?;
    dataless(path).map_err(system_error)
}

struct Suffixes {
    protected: Vec<String>,
    incomplete: Vec<String>,
}

impl Suffixes {
    fn new(guards: &Guards) -> Self {
        let lower = |suffixes: &Option<Vec<String>>| {
            suffixes
                .iter()
                .flatten()
                .map(|suffix| suffix.to_lowercase())
                .collect()
        };
        Self {
            protected: lower(&guards.skip_suffix),
            incomplete: lower(&guards.skip_ext),
        }
    }

    fn protected(&self, name: &str) -> bool {
        PACKAGES.iter().any(|suffix| name.ends_with(suffix))
            || self.protected.iter().any(|suffix| name.ends_with(suffix))
    }

    fn incomplete(&self, name: &str) -> bool {
        INCOMPLETE.iter().any(|suffix| name.ends_with(suffix))
            || self.incomplete.iter().any(|suffix| name.ends_with(suffix))
    }
}

fn check_cloud_placeholder(path: &Path) -> Result<()> {
    let name = path.to_string_lossy();
    if (name.contains("/CloudStorage/") || name.contains("/Mobile Documents/com~apple~CloudDocs/"))
        && dataless(path).map_err(system_error)?
    {
        return Err(Error::from_reason("PLACEHOLDER"));
    }
    Ok(())
}

fn check_node(path: &Path, metadata: &Metadata, suffixes: &Suffixes, nested: bool) -> Result<()> {
    if !metadata.is_file() && !metadata.is_dir() {
        return Err(Error::from_reason("UNSAFE_TYPE"));
    }
    if metadata.is_file() && metadata.len() > 0 && metadata.blocks() == 0 {
        return Err(Error::from_reason("PLACEHOLDER"));
    }
    check_cloud_placeholder(path)?;
    let name = path
        .file_name()
        .unwrap_or_default()
        .to_string_lossy()
        .to_lowercase();
    if suffixes.protected(&name) {
        return Err(Error::from_reason("PROTECTED_PACKAGE"));
    }
    if suffixes.incomplete(&name) && !(nested && metadata.is_file() && name == ".ds_store") {
        return Err(Error::from_reason("UNFINISHED"));
    }
    Ok(())
}

struct Scan {
    digest: Sha256,
    bytes: f64,
    suffixes: Suffixes,
}

impl Scan {
    fn visit(&mut self, path: &Path, relative: &str) -> Result<Metadata> {
        let metadata = fs::symlink_metadata(path).map_err(system_error)?;
        check_node(path, &metadata, &self.suffixes, !relative.is_empty())?;

        // Preserve the JSON signature format saved in existing archive receipts.
        let mut number = ryu_js::Buffer::new();
        let mut tuple = serde_json::to_string(relative).expect("strings serialize to JSON");
        tuple.insert(0, '[');
        for value in [metadata.dev(), metadata.ino()] {
            tuple.push_str(",\"");
            tuple.push_str(number.format_finite(value as f64));
            tuple.push('"');
        }
        let mtime_ms =
            metadata.mtime() as f64 * 1_000.0 + metadata.mtime_nsec() as f64 / 1_000_000.0;
        for value in [metadata.len() as f64, mtime_ms, metadata.mode() as f64] {
            tuple.push(',');
            tuple.push_str(number.format_finite(value));
        }
        tuple.push(']');
        self.digest.update(tuple.as_bytes());

        if metadata.is_dir() {
            let mut names = Vec::new();
            for entry in fs::read_dir(path).map_err(system_error)? {
                let name = entry.map_err(system_error)?.file_name();
                names.push(
                    name.into_string()
                        .map_err(|_| Error::from_reason("UNSAFE_TYPE"))?,
                );
            }
            // Node's default string sort compares UTF-16 code units.
            names.sort_unstable_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
            for name in names {
                let child = if relative.is_empty() {
                    name.clone()
                } else {
                    format!("{relative}/{name}")
                };
                self.visit(&path.join(&name), &child)?;
            }
        } else {
            self.bytes += metadata.len() as f64;
        }
        Ok(metadata)
    }
}

#[napi]
pub fn fingerprint(path: String, guards: Guards) -> Result<Fingerprint> {
    snapshot(Path::new(&path), &guards)
}

pub(crate) fn snapshot(path: &Path, guards: &Guards) -> Result<Fingerprint> {
    let mut scan = Scan {
        digest: Sha256::new(),
        bytes: 0.0,
        suffixes: Suffixes::new(guards),
    };
    let metadata = scan.visit(path, "")?;
    Ok(Fingerprint {
        dev: metadata.dev() as f64,
        ino: metadata.ino() as f64,
        dir: metadata.is_dir(),
        sig: format!("{:x}", scan.digest.finalize()),
        bytes: scan.bytes,
    })
}

#[napi]
pub fn checked_directory(path: String, guards: Guards) -> Result<String> {
    Ok(check_directory(Path::new(&path), &guards)?
        .to_string_lossy()
        .into_owned())
}

pub(crate) fn check_directory(path: &Path, guards: &Guards) -> Result<PathBuf> {
    let path = path
        .to_str()
        .ok_or_else(|| Error::from_reason("UNSAFE_PATH"))?;
    let suffixes = Suffixes::new(guards);
    let cloud_root = path
        .rsplit_once("/CloudStorage/")
        .and_then(|(prefix, tail)| {
            let provider = tail.split('/').next()?;
            (!prefix.is_empty() && !provider.is_empty())
                .then(|| PathBuf::from(format!("{prefix}/CloudStorage/{provider}")))
        });

    let mut nearest = PathBuf::from("/");
    let mut parent = PathBuf::from("/");
    let mut missing = false;
    for name in path
        .trim_start_matches('/')
        .split('/')
        .filter(|name| !name.is_empty())
    {
        parent.push(name);
        let lower = name.to_lowercase();
        if suffixes.protected(&lower) || suffixes.incomplete(&lower) {
            return Err(Error::from_reason("PROTECTED_PATH"));
        }
        if missing {
            continue;
        }
        match fs::symlink_metadata(&parent) {
            Ok(metadata) if metadata.is_dir() => {
                check_cloud_placeholder(&parent)?;
                nearest.clone_from(&parent);
            }
            Ok(_) => return Err(Error::from_reason("UNSAFE_PARENT")),
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                if cloud_root
                    .as_ref()
                    .is_some_and(|cloud| cloud.starts_with(&parent))
                {
                    return Err(Error::from_reason("CLOUD_UNAVAILABLE"));
                }
                missing = true;
            }
            Err(error) => return Err(system_error(error)),
        }
    }
    Ok(nearest)
}
