mod apple_text;
mod document_text;
mod office_text;
mod text_kinds;

use serde::{Deserialize, Serialize};
use std::fs;
use std::io::{self, Read};
#[cfg(target_os = "macos")]
use std::os::macos::fs::MetadataExt;
use std::path::{Component, Path, PathBuf};

const HOLD_SECONDS: u64 = 30 * 86_400;

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "kebab-case")]
enum ReviewAction {
    Ignore,
    Hold,
    Resume,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
struct Disposition {
    ignored: bool,
    hold_until: Option<u64>,
}

fn disposition(action: ReviewAction, now: u64) -> Disposition {
    Disposition {
        ignored: matches!(action, ReviewAction::Ignore),
        hold_until: matches!(action, ReviewAction::Hold).then(|| now.saturating_add(HOLD_SECONDS)),
    }
}

#[derive(Deserialize)]
#[serde(tag = "command", rename_all = "kebab-case")]
enum Request {
    Children {
        folder: PathBuf,
        root: PathBuf,
    },
    Disposition {
        action: ReviewAction,
        now: u64,
    },
    Inventory {
        folder: PathBuf,
        #[serde(default)]
        cloud: bool,
    },
    Extract {
        path: PathBuf,
        limit: usize,
        max_pages: usize,
    },
}

#[derive(Serialize)]
struct Folder {
    path: PathBuf,
    name: String,
}

fn ordinary_directory(dir: &Path) -> io::Result<PathBuf> {
    if dir == Path::new("/")
        || !dir.is_absolute()
        || dir
            .components()
            .any(|item| matches!(item, Component::ParentDir))
    {
        return Err(io::Error::from(io::ErrorKind::InvalidInput));
    }
    let resolved = fs::canonicalize(dir)?;
    if !fs::symlink_metadata(dir)?.is_dir() {
        return Err(io::Error::from(io::ErrorKind::InvalidInput));
    }
    Ok(resolved)
}

fn excluded_name(name: &str) -> bool {
    name.starts_with('.')
        || [
            ".app",
            ".bundle",
            ".framework",
            ".pkg",
            ".photoslibrary",
            ".logicx",
            ".band",
            ".fcpbundle",
            ".lrdata",
            ".catalog",
            ".vst",
            ".vst3",
            ".component",
            ".aaxplugin",
        ]
        .iter()
        .any(|suffix| name.to_ascii_lowercase().ends_with(suffix))
}

fn children(folder: &Path, root: &Path) -> io::Result<Vec<Folder>> {
    let anchor = match ordinary_directory(root) {
        Err(error) if error.kind() == io::ErrorKind::NotFound && folder == root => {
            return Ok(vec![]);
        }
        result => result?,
    };
    let resolved = match ordinary_directory(folder) {
        Err(error) if error.kind() == io::ErrorKind::NotFound && folder == root => {
            return Ok(vec![]);
        }
        result => result?,
    };
    if !resolved.starts_with(&anchor) {
        return Err(io::Error::from(io::ErrorKind::PermissionDenied));
    }
    let mut folders = Vec::new();
    for entry in fs::read_dir(resolved)? {
        let entry = entry?;
        if !entry.file_type()?.is_dir() {
            continue;
        }
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        if !excluded_name(&name) {
            folders.push(Folder {
                path: folder.join(&name),
                name,
            });
        }
    }
    folders.sort_unstable_by(|a, b| a.name.cmp(&b.name));
    Ok(folders)
}

fn inventory(folder: &Path) -> io::Result<Vec<String>> {
    let mut names = Vec::new();
    for entry in fs::read_dir(folder)? {
        if let Ok(name) = entry?.file_name().into_string() {
            names.push(name);
        }
    }
    names.sort_unstable();
    Ok(names)
}

fn cloud_inventory(folder: &Path, names: Vec<String>) -> serde_json::Value {
    #[cfg(target_os = "macos")]
    let dataless: Vec<_> = names.iter().filter(|name| {
        const SF_DATALESS: u32 = 0x4000_0000;
        fs::symlink_metadata(folder.join(name)).is_ok_and(|metadata| metadata.st_flags() & SF_DATALESS != 0)
    }).collect();
    #[cfg(not(target_os = "macos"))]
    let dataless: Vec<&String> = Vec::new();
    serde_json::json!({ "names": names, "dataless": dataless })
}

#[cfg(target_os = "macos")]
fn exclusive_rename(source: &std::ffi::OsStr, destination: &std::ffi::OsStr) -> io::Result<()> {
    use std::ffi::{CString, c_char, c_int, c_uint};
    use std::os::unix::ffi::OsStrExt;
    unsafe extern "C" {
        fn renamex_np(source: *const c_char, destination: *const c_char, flags: c_uint) -> c_int;
    }
    const RENAME_EXCL: c_uint = 0x0000_0004;
    let source = CString::new(source.as_bytes())?;
    let destination = CString::new(destination.as_bytes())?;
    // The kernel performs the existence check and rename as one operation.
    let result = unsafe { renamex_np(source.as_ptr(), destination.as_ptr(), RENAME_EXCL) };
    if result == 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

fn execute(request: Request) -> Result<serde_json::Value, Box<dyn std::error::Error>> {
    match request {
        Request::Children { folder, root } => Ok(serde_json::to_value(children(&folder, &root)?)?),
        Request::Disposition { action, now } => Ok(serde_json::to_value(disposition(action, now))?),
        Request::Inventory { folder, cloud } => {
            let names = inventory(&folder)?;
            Ok(if cloud { cloud_inventory(&folder, names) } else { serde_json::to_value(names)? })
        }
        Request::Extract {
            path,
            limit,
            max_pages,
        } => Ok(serde_json::to_value(document_text::extract(
            &path, limit, max_pages,
        )?)?),
    }
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    #[cfg(target_os = "macos")]
    {
        let args = std::env::args_os().skip(1).collect::<Vec<_>>();
        if let [command, source, destination] = args.as_slice() {
            if command == "rename-exclusive" {
                if let Err(err) = exclusive_rename(source, destination) {
                    println!("{}", err.raw_os_error().unwrap_or(22));
                    std::process::exit(1);
                }
                return Ok(());
            }
        }
    }
    let mut input = String::new();
    io::stdin().take(1024 * 1024).read_to_string(&mut input)?;
    serde_json::to_writer(
        io::stdout().lock(),
        &execute(serde_json::from_str(&input)?)?,
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hold_is_thirty_days_and_resume_clears_it() {
        assert_eq!(
            disposition(ReviewAction::Hold, 10),
            Disposition {
                ignored: false,
                hold_until: Some(2_592_010)
            }
        );
        assert_eq!(
            disposition(ReviewAction::Resume, 10),
            Disposition {
                ignored: false,
                hold_until: None
            }
        );
        assert_eq!(
            disposition(ReviewAction::Ignore, 10),
            Disposition {
                ignored: true,
                hold_until: None
            }
        );
    }

    #[test]
    fn folder_browser_hides_links_and_packages_and_respects_the_root() {
        use std::os::unix::fs::symlink;
        let root =
            std::env::temp_dir().join(format!("filefilter-core-test-{}", std::process::id()));
        let parent = root.join("Parent");
        fs::create_dir_all(parent.join("Album")).unwrap();
        fs::create_dir_all(parent.join(".private")).unwrap();
        fs::create_dir_all(parent.join("Example.app")).unwrap();
        symlink(&root, parent.join("Link")).unwrap();
        let result = children(&parent, &parent).unwrap();
        assert_eq!(
            result
                .iter()
                .map(|item| item.name.as_str())
                .collect::<Vec<_>>(),
            ["Album"]
        );
        assert!(children(&root, &parent).is_err());
        fs::remove_dir_all(root).unwrap();
    }
}
