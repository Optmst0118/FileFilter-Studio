use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use napi::{Error, Result};
use napi_derive::napi;
use serde_json::Value;

use crate::storage::atomic_replace;

fn appended(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(suffix);
    PathBuf::from(name)
}

fn finite(value: &Value) -> bool {
    value.as_f64().is_some_and(f64::is_finite)
}

fn valid_learned(value: &Value) -> bool {
    value.as_object().is_some_and(|items| {
        items
            .values()
            .all(|record| record["dest"].is_string() && finite(&record["count"]))
    })
}

fn valid_review(review: &Value) -> bool {
    review.is_null()
        || (review["file"].is_string()
            && review["ignored"].is_boolean()
            && (review["hold_until"].is_null() || finite(&review["hold_until"])))
}

fn validate_state(content: &str) -> io::Result<()> {
    let value: Value = serde_json::from_str(content)?;
    let version = value
        .get("version")
        .is_none_or(|field| field.as_f64() == Some(1.0));
    let files = value["files"].as_object().is_some_and(|files| {
        files.iter().all(|(path, file)| {
            Path::new(path).is_absolute()
                && ["first_seen", "size", "mtime"]
                    .iter()
                    .all(|field| finite(&file[*field]))
                && (file["assigned"].is_null() || file["assigned"].is_string())
                && valid_review(&file["review"])
        })
    });
    let learned = value
        .get("learned")
        .is_none_or(|map| valid_learned(&map["by_course"]) && valid_learned(&map["by_ext"]));
    let samples = value.get("examples").is_none_or(|list| {
        list.as_array().is_some_and(|samples| {
            samples.iter().all(|sample| {
                ["key", "name", "dest"]
                    .iter()
                    .all(|field| sample[*field].is_string())
                    && finite(&sample["at"])
                    && sample["vector"]
                        .as_array()
                        .is_some_and(|values| values.len() == 384 && values.iter().all(finite))
            })
        })
    });
    let targets = value.get("targets").is_none_or(|map| {
        map.as_object()
            .is_some_and(|items| items.values().all(finite))
    });
    if value.is_object() && version && files && learned && samples && targets {
        Ok(())
    } else {
        Err(io::Error::new(io::ErrorKind::InvalidData, "台账结构无效"))
    }
}

fn read_state(path: &Path) -> io::Result<String> {
    let raw = fs::read_to_string(path)?;
    validate_state(&raw)?;
    Ok(raw)
}

fn persist(path: &Path, raw: &str) -> io::Result<()> {
    validate_state(raw)?;
    let backup = appended(path, ".bak");
    match read_state(path) {
        Ok(previous) if previous == raw => return Ok(()),
        Ok(previous) => atomic_replace(&backup, previous.as_bytes())?,
        Err(err) if err.kind() == io::ErrorKind::NotFound => {
            if !backup.try_exists()? {
                atomic_replace(&backup, raw.as_bytes())?;
            }
        }
        Err(err) => return Err(err),
    }
    atomic_replace(path, raw.as_bytes())
}

#[napi(object)]
pub struct StateRead {
    pub raw: String,
    pub recovered: bool,
}

fn load(path: &Path, initial: &str, recovery_id: &str) -> io::Result<StateRead> {
    let backup = appended(path, ".bak");
    let error = match read_state(path) {
        Ok(raw) => {
            if !backup.try_exists()? {
                atomic_replace(&backup, raw.as_bytes())?;
            }
            return Ok(StateRead {
                raw,
                recovered: false,
            });
        }
        Err(err) => err,
    };
    let missing = error.kind() == io::ErrorKind::NotFound;
    let recovered = match read_state(&backup) {
        Ok(raw) => raw,
        Err(err) if missing && err.kind() == io::ErrorKind::NotFound => {
            persist(path, initial)?;
            return Ok(StateRead {
                raw: initial.to_owned(),
                recovered: false,
            });
        }
        Err(_) => return Err(error),
    };
    if !missing {
        if recovery_id.is_empty()
            || !recovery_id
                .bytes()
                .all(|id| id.is_ascii_hexdigit() || id == b'-')
        {
            return Err(io::Error::from(io::ErrorKind::InvalidInput));
        }
        let damaged = appended(path, &format!(".damaged-{recovery_id}"));
        atomic_replace(&damaged, &fs::read(path)?)?;
    }
    atomic_replace(path, recovered.as_bytes())?;
    Ok(StateRead {
        raw: recovered,
        recovered: true,
    })
}

fn state_error(error: io::Error) -> Error {
    Error::from_reason(format!("state.json 无法读写：{error}"))
}

#[napi]
pub fn load_state(path: String, initial: String, recovery_id: String) -> Result<StateRead> {
    load(Path::new(&path), &initial, &recovery_id).map_err(state_error)
}

#[napi]
pub fn save_state(path: String, raw: String) -> Result<()> {
    persist(Path::new(&path), &raw).map_err(state_error)
}
