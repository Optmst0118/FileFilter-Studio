use std::fs::{self, OpenOptions};
use std::io::{self, Read};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::Path;

use napi::bindgen_prelude::*;
use napi_derive::napi;
use serde::Serialize;
use serde_json::{Value, json};

use crate::fingerprint::{Guards, absolute_path};
use crate::recovery;
use crate::storage::atomic_replace;

const RECEIPT_SUFFIX: &str = "_分流.json";

fn receipt_name(name: &str) -> bool {
    let Some(stamp) = name.strip_suffix(RECEIPT_SUFFIX) else {
        return false;
    };
    let (date, clock_tail) = match stamp.split_once('-') {
        Some(parts) => parts,
        None => return false,
    };
    let (clock, nonce) = clock_tail
        .split_once('-')
        .map_or((clock_tail, None), |(time, id)| (time, Some(id)));
    date.len() == 8
        && date.bytes().all(|byte| byte.is_ascii_digit())
        && clock.len() == 6
        && clock.bytes().all(|byte| byte.is_ascii_digit())
        && nonce.is_none_or(|id| {
            id.len() == 12
                && id
                    .bytes()
                    .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
        })
}

fn names(dir: &Path) -> io::Result<Vec<String>> {
    let mut names = vec![];
    let entries = match fs::read_dir(dir) {
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(names),
        entries => entries?,
    };
    for entry in entries {
        if let Ok(name) = entry?.file_name().into_string() {
            if receipt_name(&name) {
                names.push(name);
            }
        }
    }
    names.sort_unstable_by(|a, b| b.cmp(a));
    Ok(names)
}

pub(crate) fn read_document(path: &Path) -> io::Result<(Value, f64)> {
    let mut file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    let stat = file.metadata()?;
    if !stat.is_file() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "expected ordinary receipt",
        ));
    }
    let mut content = Vec::new();
    file.read_to_end(&mut content)?;
    let data = decode_document(&content)?;
    let mtime = stat.mtime() as f64 * 1000.0 + stat.mtime_nsec() as f64 / 1_000_000.0;
    Ok((data, mtime))
}

fn decode_document(content: &[u8]) -> io::Result<Value> {
    let mut data: Value = serde_json::from_slice(content)?;
    if data.is_array() {
        data = json!({ "version": 1, "items": data });
    }
    let valid_version = data
        .get("version")
        .is_none_or(|version| matches!(version.as_f64(), Some(1.0 | 2.0)));
    let valid_items = data["items"].as_array().is_some_and(|items| {
        items.iter().all(|item| {
            ["src", "dst", "status"]
                .iter()
                .all(|field| item[*field].is_string())
        })
    });
    if !valid_version || !valid_items {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "invalid receipt structure",
        ));
    }
    Ok(data)
}

pub(crate) fn moved(status: &str) -> bool {
    matches!(status, "moved" | "conflict_renamed" | "maintenance_moved")
}

pub(crate) fn trash_location(path: &str) -> Option<&Path> {
    let path = absolute_path(path)?;
    path.parent()?.ancestors().any(|dir| {
        dir.file_name().is_some_and(|name| name == ".Trash" || name == ".Trashes")
    }).then_some(path)
}

pub(crate) fn restorable_trash(item: &Value) -> bool {
    item["status"].as_str().is_some_and(|status| matches!(status, "trashed" | "maintenance_trashed"))
        && item["placed"]["sig"].is_string()
        && item["dst"].as_str().and_then(trash_location).is_some()
}

pub(crate) fn receipt_path<'a>(dir: &str, file: &'a str) -> Result<&'a Path> {
    let path = Path::new(file);
    if absolute_path(file).is_none()
        || path.parent() != Some(Path::new(dir))
        || !path
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(receipt_name)
    {
        return Err(Error::from_reason("凭据文件无效"));
    }
    Ok(path)
}

#[napi]
pub fn receipt_names(dir: String) -> Result<Vec<String>> {
    names(Path::new(&dir)).map_err(|err| Error::from_reason(err.to_string()))
}

#[napi]
pub fn read_receipt(dir: String, file: String) -> Result<String> {
    let path = receipt_path(&dir, &file)?;
    let (data, _) =
        read_document(path).map_err(|_| Error::from_reason("凭据无法读取或格式无效"))?;
    Ok(data.to_string())
}

#[napi]
pub fn write_receipt(dir: String, file: String, raw: String) -> Result<()> {
    let path = receipt_path(&dir, &file)?;
    decode_document(raw.as_bytes()).map_err(|_| Error::from_reason("凭据格式无效"))?;
    atomic_replace(path, raw.as_bytes()).map_err(|err| Error::from_reason(err.to_string()))
}

#[napi(object, object_from_js = false)]
pub struct RecoveryReport {
    pub changed: bool,
    pub csv_error: bool,
}

#[napi]
pub fn recover_receipt(dir: String, file: String, guards: Guards) -> Result<RecoveryReport> {
    let path = receipt_path(&dir, &file)?;
    let (mut data, _) =
        read_document(path).map_err(|_| Error::from_reason("凭据无法读取或格式无效"))?;
    if data["version"].as_f64() != Some(2.0) || !recovery::reconcile(&mut data, &guards)? {
        return Ok(RecoveryReport {
            changed: false,
            csv_error: false,
        });
    }
    store_document(path, &data)?;
    let csv_error = store_csv(path, data["items"].as_array().expect("verified receipt")).is_err();
    Ok(RecoveryReport {
        changed: true,
        csv_error,
    })
}

pub(crate) fn store_document(path: &Path, data: &Value) -> Result<()> {
    let raw = serde_json::to_string_pretty(data)
        .map_err(|error| Error::from_reason(error.to_string()))?
        + "\n";
    atomic_replace(path, raw.as_bytes()).map_err(|error| Error::from_reason(error.to_string()))
}

pub(crate) fn store_csv(path: &Path, items: &[Value]) -> Result<()> {
    use std::fmt::Write;
    let quote = |value: &Value| {
        format!(
            "\"{}\"",
            value.as_str().unwrap_or_default().replace('"', "\"\"")
        )
    };
    let mut raw = String::from("\u{feff}原路径,新路径,字节,状态\n");
    for (index, item) in items.iter().enumerate() {
        if index > 0 {
            raw.push('\n');
        }
        let bytes = match &item["bytes"] {
            Value::String(value) => value.clone(),
            Value::Number(value) => value.to_string(),
            _ => String::new(),
        };
        let _ = write!(
            raw,
            "{},{},{},{}",
            quote(&item["src"]),
            quote(&item["dst"]),
            bytes,
            quote(&item["status"])
        );
    }
    atomic_replace(&path.with_extension("csv"), raw.as_bytes())
        .map_err(|error| Error::from_reason(error.to_string()))
}

#[derive(Serialize)]
struct Summary {
    file: String,
    name: String,
    mtime: f64,
    created_at: Option<String>,
    count: usize,
    names: Vec<String>,
    undoable: usize,
    in_trash: usize,
    irreversible: usize,
    failed: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    failure_reason: Option<Value>,
    unresolved: usize,
}

#[derive(Serialize)]
struct Move<'a> {
    src: &'a str,
    dst: &'a str,
    folder: &'a Path,
    bytes: Option<f64>,
    restored: bool,
}

fn summarize(path: &Path, name: &str, mtime: f64, document: &Value, items: &[Value]) -> Summary {
    let mut summary = Summary {
        file: path.to_string_lossy().into_owned(),
        name: name.strip_suffix(RECEIPT_SUFFIX).unwrap_or(name).to_owned(),
        mtime,
        created_at: document["created_at"].as_str().map(str::to_owned),
        count: items.len(),
        names: items.iter().take(3).filter_map(|item| {
            Path::new(item["src"].as_str()?).file_name()?.to_str().map(str::to_owned)
        }).collect(),
        undoable: 0,
        in_trash: 0,
        irreversible: 0,
        failed: 0,
        failure_reason: None,
        unresolved: 0,
    };
    for item in items {
        let status = item["status"].as_str().unwrap_or_default();
        if moved(status) {
            summary.undoable += 1;
        } else {
            match status {
                "trashed" | "maintenance_trashed" => {
                    summary.in_trash += 1;
                    if restorable_trash(item) {
                        summary.undoable += 1;
                    }
                }
                "duplicate_removed" | "legacy_duplicate_removed" => summary.irreversible += 1,
                "failed" | "blocked" => {
                    if summary.failed == 0 {
                        summary.failure_reason = item.get("reason").cloned();
                    }
                    summary.failed += 1;
                }
                "copied_source_kept" | "interrupted" | "restore_interrupted" => {
                    summary.unresolved += 1
                }
                _ => {}
            }
        }
    }
    summary
}

fn history(items: &[Value]) -> Vec<Move<'_>> {
    items
        .iter()
        .filter_map(|item| {
            let status = item["status"].as_str()?;
            let dst = item["dst"].as_str()?;
            if !(moved(status) || status == "restored") || absolute_path(dst).is_none()
                || item["kind"].as_str().is_some_and(|kind| matches!(kind, "trash" | "maintenance") && trash_location(dst).is_some()) {
                return None;
            }
            Some(Move {
                src: item["src"].as_str()?,
                dst,
                folder: Path::new(dst).parent()?,
                bytes: item
                    .get("bytes")
                    .and_then(Value::as_f64)
                    .map(|n| n.max(0.0)),
                restored: status == "restored",
            })
        })
        .collect()
}

#[napi]
pub fn receipt_projection(dir: String, include_moves: bool) -> Result<String> {
    let dir = Path::new(&dir);
    let names = names(dir).map_err(|err| Error::from_reason(err.to_string()))?;
    let mut decoded = Vec::new();
    let mut invalid = 0;
    for name in names {
        let file = dir.join(&name);
        let (data, mtime) = match read_document(&file) {
            Ok(result) => result,
            Err(_) => {
                invalid += 1;
                continue;
            }
        };
        let Some(items) = data["items"].as_array() else {
            continue;
        };
        if include_moves {
            let moves = history(items);
            if !moves.is_empty() {
                decoded.push(json!({ "name": name, "mtime": mtime, "created_at": data.get("created_at"), "items": moves }));
            }
        } else {
            decoded.push(json!(summarize(&file, &name, mtime, &data, items)));
        }
    }
    Ok(json!({ "invalid": invalid, "records": decoded }).to_string())
}
