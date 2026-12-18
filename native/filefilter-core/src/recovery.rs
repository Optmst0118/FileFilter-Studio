use std::fs;
use std::io;
use std::os::unix::fs::MetadataExt;
use std::path::Path;

use napi::{Error, Result};
use napi_derive::napi;
use serde_json::Value;

use crate::fingerprint::{Guards, absolute_path, check_directory, snapshot, system_error};
use crate::receipts::moved;

fn verified(path: &Path, signature: Option<&str>, guards: &Guards) -> bool {
    let Some(signature) = signature else {
        return false;
    };
    path.parent()
        .is_some_and(|parent| check_directory(parent, guards).is_ok())
        && snapshot(path, guards).is_ok_and(|current| current.sig == signature)
}

fn field_path<'a>(item: &'a Value, field: &str) -> Option<&'a Path> {
    absolute_path(item[field].as_str()?)
}

#[napi]
pub fn signature_on_disk(path: String, signature: String, guards: Guards) -> bool {
    absolute_path(&path).is_some_and(|path| verified(path, Some(&signature), &guards))
}

pub(crate) fn outcome<'a>(item: &'a Value, guards: &Guards) -> &'a str {
    let (Some(source), Some(destination)) = (field_path(item, "src"), field_path(item, "dst"))
    else {
        return "interrupted";
    };
    let candidate = if item["placed"].is_null() {
        &item["candidate"]
    } else {
        &item["placed"]
    };
    if !verified(destination, candidate["sig"].as_str(), guards)
        || !source
            .parent()
            .is_some_and(|parent| check_directory(parent, guards).is_ok())
    {
        return "interrupted";
    }
    match fs::symlink_metadata(source) {
        Ok(_) if verified(source, item["from"]["sig"].as_str(), guards) => "copied_source_kept",
        Err(err) if err.kind() == io::ErrorKind::NotFound => item["result"]
            .as_str()
            .filter(|status| moved(status) || *status == "restored")
            .unwrap_or("interrupted"),
        _ => "interrupted",
    }
}

#[napi]
pub fn move_outcome(raw: String, guards: Guards) -> Result<String> {
    let item: Value =
        serde_json::from_str(&raw).map_err(|_| Error::from_reason("INVALID_RECEIPT"))?;
    Ok(outcome(&item, &guards).to_owned())
}

fn temporary(item: &Value) -> Option<&Path> {
    let target_dir = field_path(item, "dst")?.parent()?;
    let path = field_path(item, "tmp")?;
    let nonce = path.file_name()?.to_str()?.strip_prefix(".ff-transfer-")?;
    if path.parent() != Some(target_dir)
        || nonce.len() != 36
        || !nonce
            .bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c) || c == b'-')
    {
        return None;
    }
    Some(path)
}

fn clean_stage(item: &Value, guards: &Guards) -> Result<()> {
    let Some(path) = temporary(item) else {
        return Ok(());
    };
    check_directory(path.parent().expect("temporary path has a parent"), guards)?;
    let metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(err) => return Err(system_error(err)),
    };
    if item.get("tmpDevice").is_some() || item.get("tmpInode").is_some() {
        if !metadata.is_dir()
            || item["tmpDevice"].as_str() != Some(&metadata.dev().to_string())
            || item["tmpInode"].as_str() != Some(&metadata.ino().to_string())
        {
            return Ok(());
        }
    }
    if metadata.is_dir() {
        fs::remove_dir_all(path).map_err(system_error)?;
    } else if metadata.is_file() {
        // Early Studio receipts used a regular file for flat copies.
        fs::remove_file(path).map_err(system_error)?;
    }
    Ok(())
}

pub(crate) fn reconcile(data: &mut Value, guards: &Guards) -> Result<bool> {
    let Some(items) = data["items"].as_array_mut() else {
        return Ok(false);
    };
    let mut changed = false;
    for item in items {
        let status = match item["status"].as_str() {
            Some("moving") => {
                clean_stage(item, guards)?;
                let recovered = outcome(item, guards).to_owned();
                if moved(&recovered) && item["placed"].is_null() {
                    item["placed"] = item["candidate"].clone();
                }
                recovered
            }
            Some("restoring") => {
                let restore = &item["restore"];
                clean_stage(restore, guards)?;
                if outcome(restore, guards) == "restored" {
                    "restored"
                } else {
                    "restore_interrupted"
                }
                .into()
            }
            Some("queued" | "trashing") => "interrupted".into(),
            _ => continue,
        };
        item["status"] = status.into();
        changed = true;
    }
    Ok(changed)
}
