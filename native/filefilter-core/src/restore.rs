use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use futures::executor::block_on;
use napi::{Env, Error, Result, bindgen_prelude::Object};
use napi_derive::napi;
use serde_json::{Value, json};

use crate::batch::{BatchEffect, HostReply, apply_patch, reason, relocate};
use crate::fingerprint::{Guards, absolute_path, check_directory, snapshot, system_error};
use crate::receipts::{moved, read_document, receipt_path, restorable_trash, store_csv, store_document};
use crate::recovery::outcome;
use crate::transfer::MoveRequest;
use crate::worker::{self, Host};

#[napi(object, object_from_js = false)]
#[derive(Default)]
pub struct RestoreReport {
    pub ok: u32,
    pub fail: u32,
    pub errors: Vec<String>,
    pub csv_error: bool,
}

fn present(path: &Path) -> Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(system_error(error)),
    }
}

fn restore_path(original: &Path) -> Result<PathBuf> {
    if !present(original)? {
        return Ok(original.to_owned());
    }
    let name = original
        .file_name()
        .expect("absolute filename")
        .to_string_lossy();
    let extension = name.rfind('.').filter(|index| *index > 0);
    let (stem, extension) = name.split_at(extension.unwrap_or(name.len()));
    for number in 1_u64.. {
        let suffix = if number == 1 {
            String::new()
        } else {
            number.to_string()
        };
        let candidate = original.with_file_name(format!("{stem}_restored{suffix}{extension}"));
        if !present(&candidate)? {
            return Ok(candidate);
        }
    }
    unreachable!()
}

fn prepare(item: &Value, guards: &Guards, watch: &[String]) -> Result<MoveRequest> {
    let src = item["src"]
        .as_str()
        .and_then(absolute_path)
        .ok_or_else(|| Error::from_reason("UNSAFE_PATH"))?;
    let dst = item["dst"]
        .as_str()
        .and_then(absolute_path)
        .ok_or_else(|| Error::from_reason("UNSAFE_PATH"))?;
    if src == dst {
        return Err(Error::from_reason("ROLLBACK_SAME_PATH"));
    }
    check_directory(dst.parent().expect("absolute filename"), guards)?;
    let found = snapshot(dst, guards);
    let from = if item["placed"].is_null() {
        found?
    } else {
        found
            .ok()
            .filter(|current| item["placed"]["sig"].as_str() == Some(current.sig.as_str()))
            .ok_or_else(|| Error::from_reason("ARCHIVE_CHANGED"))?
    };
    let target = restore_path(src)?;
    if watch
        .iter()
        .any(|folder| Path::new(folder).starts_with(dst))
    {
        return Err(Error::from_reason("WATCH_DIR"));
    }
    Ok(MoveRequest {
        src: dst.to_string_lossy().into_owned(),
        dst: target.to_string_lossy().into_owned(),
        from,
        parent: None,
        parent_inode: None,
        parent_dev: None,
        cross_volume: None,
    })
}

fn restored_status(item: &Value, guards: &Guards) -> Option<&'static str> {
    let restore = &item["restore"];
    if restore.is_null() {
        return None;
    }
    let result = outcome(restore, guards);
    if result == "restored" {
        return Some("restored");
    }
    let archived = item["dst"].as_str().and_then(absolute_path);
    if result == "copied_source_kept"
        || archived.is_some_and(|path| matches!(present(path), Ok(false)))
    {
        return Some("restore_interrupted");
    }
    None
}

#[napi]
pub fn rollback_archive<'env>(
    env: &'env Env,
    dir: String,
    file: String,
    guards: Guards,
    watch: Vec<String>,
    trash_available: bool,
    selected: Option<u32>,
    host: Host<BatchEffect, HostReply>,
) -> Result<Object<'env>> {
    worker::run(env, move || {
        let receipt = receipt_path(&dir, &file)?;
        let (mut journal, _) =
            read_document(receipt).map_err(|_| Error::from_reason("凭据文件无效"))?;
        journal["version"] = 2.into();
        let items = journal["items"].as_array_mut().expect("verified receipt");
        for item in &mut *items {
            if item["status"] == "duplicate_removed" {
                item["status"] = "legacy_duplicate_removed".into();
            }
        }
        let total = items.len();
        let mut host = |effect| block_on(async { host.call_async_catch(effect).await?.await });
        let mut report = RestoreReport::default();
        let maintenance_guards = Guards { skip_suffix: None, skip_ext: None };
        for index in (0..total).rev() {
            if selected.is_some_and(|selected| selected as usize != index) {
                continue;
            }
            let item = &journal["items"][index];
            let previous = item["status"].as_str().unwrap_or_default();
            if !moved(previous) && !restorable_trash(item) {
                continue;
            }
            let guards = if previous == "maintenance_trashed" { &maintenance_guards } else { &guards };
            let previous = previous.to_owned();
            let attempted = match prepare(item, guards, &watch) {
                Err(error) => Err(reason(error, &mut host)),
                Ok(request) => {
                    journal["items"][index]["restore"] = json!({
                        "src": request.src, "dst": request.dst, "from": request.from, "result": "restored"
                    });
                    journal["items"][index]["status"] = "restoring".into();
                    store_document(receipt, &journal)?;
                    relocate(&request, guards, trash_available, &mut host, |patch| {
                        apply_patch(&mut journal["items"][index]["restore"], patch)?;
                        store_document(receipt, &journal)?;
                        Ok(())
                    })
                    .map(|_| request.dst)
                }
            };

            let item = &mut journal["items"][index];
            match attempted {
                Ok(restored_to) => {
                    item["status"] = "restored".into();
                    item["restored_to"] = restored_to.into();
                }
                Err(error) => {
                    item["status"] = restored_status(item, guards).unwrap_or(&previous).into();
                    item["reason"] = error.into();
                }
            }
            if item["status"] == "restored" {
                report.ok += 1;
            } else {
                report.fail += 1;
                if report.errors.len() < 3 {
                    report
                        .errors
                        .push(item["reason"].as_str().unwrap_or_default().to_owned());
                }
            }
            store_document(receipt, &journal)?;
        }
        report.csv_error = store_csv(
            receipt,
            journal["items"].as_array().expect("verified receipt"),
        )
        .is_err();
        Ok(report)
    })
}
