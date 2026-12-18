use std::path::Path;

use futures::executor::block_on;
use napi::{Env, Error, Result, bindgen_prelude::Object};
use napi_derive::napi;
use serde_json::{Map, Value, json};

use crate::fingerprint::{Fingerprint, Guards, check_directory};
use crate::receipts::{moved, receipt_path, store_csv, store_document};
use crate::recovery::outcome;
use crate::transfer::{MovePatch, MoveRequest, transfer};
use crate::worker::{self, Host};

#[napi(object, object_from_js = false)]
#[derive(Default)]
pub struct BatchEffect {
    pub progress: Option<Progress>,
    pub trash: Option<String>,
    pub failure_code: Option<String>,
}

#[napi(object, object_from_js = false)]
pub struct Progress {
    pub done: u32,
    pub total: u32,
    pub name: String,
}

#[napi(object, object_to_js = false)]
pub struct HostReply {
    pub failure: Option<String>,
    pub trash_path: Option<String>,
}

#[napi(object, object_from_js = false)]
pub struct ArchivedFile {
    pub src: String,
    pub dst: String,
}

#[napi(object, object_from_js = false)]
#[derive(Default)]
pub struct BatchReport {
    pub completed: Vec<String>,
    pub failed: u32,
    pub moved: Vec<ArchivedFile>,
    pub reason: Option<String>,
    pub blocked: bool,
    pub csv_error: bool,
    pub fatal: Option<String>,
}

fn journal_item(plan: &Value) -> Result<Value> {
    if !plan["src"].is_string() || !plan["dst"].is_string() {
        return Err(Error::from_reason("凭据格式无效"));
    }
    let mut item = Map::new();
    for key in [
        "src",
        "dst",
        "kind",
        "rule",
        "from",
        "bytes",
        "parent",
        "parentInode",
        "parentDev",
        "crossVolume",
        "reason",
    ] {
        if let Some(value) = plan.get(key) {
            item.insert(key.to_owned(), value.clone());
        }
    }
    let status = plan["status"].as_str();
    item.insert(
        "status".into(),
        if status == Some("blocked") {
            "blocked"
        } else {
            "queued"
        }
        .into(),
    );
    item.insert(
        "result".into(),
        if status == Some("conflict_renamed") {
            "conflict_renamed"
        } else {
            "moved"
        }
        .into(),
    );
    Ok(Value::Object(item))
}

pub(crate) fn reason(
    error: Error,
    host: &mut impl FnMut(BatchEffect) -> Result<HostReply>,
) -> String {
    host(BatchEffect {
        failure_code: Some(error.reason),
        ..Default::default()
    })
    .ok()
    .and_then(|reply| reply.failure)
    .unwrap_or_else(|| "文件操作失败".into())
}

pub(crate) fn apply_patch(target: &mut Value, patch: MovePatch) -> Result<()> {
    let Value::Object(fields) =
        serde_json::to_value(patch).map_err(|error| Error::from_reason(error.to_string()))?
    else {
        unreachable!("move patch serializes to an object");
    };
    target.as_object_mut().expect("journal item").extend(fields);
    Ok(())
}

pub(crate) fn retire(
    path: String,
    host: &mut impl FnMut(BatchEffect) -> Result<HostReply>,
) -> std::result::Result<Option<String>, String> {
    let reply = host(BatchEffect {
        trash: Some(path),
        ..Default::default()
    })
    .map_err(|error| reason(error, host))?;
    match reply.failure {
        Some(failure) => Err(failure),
        None => Ok(reply.trash_path),
    }
}

pub(crate) fn relocate(
    request: &MoveRequest,
    guards: &Guards,
    trash_available: bool,
    host: &mut impl FnMut(BatchEffect) -> Result<HostReply>,
    mut persist: impl FnMut(MovePatch) -> Result<()>,
) -> std::result::Result<Fingerprint, String> {
    let mut trash_failure = None;
    let result = transfer(request, guards, trash_available, |effect| {
        if let Some(patch) = effect.journal {
            persist(patch)?;
        }
        if let Some(trash) = effect.trash {
            if let Err(failure) = retire(trash, host) {
                trash_failure = Some(failure);
                return Err(Error::from_reason("HOST_EFFECT_FAILED"));
            }
        }
        Ok(())
    });
    result.map_err(|error| trash_failure.unwrap_or_else(|| reason(error, host)))
}

fn perform(
    receipt: &Path,
    journal: &mut Value,
    guards: &Guards,
    trash_available: bool,
    show_progress: bool,
    host: &mut impl FnMut(BatchEffect) -> Result<HostReply>,
) -> Result<()> {
    let total = journal["items"]
        .as_array()
        .expect("initialized receipt")
        .len();
    for index in 0..total {
        let item = &journal["items"][index];
        if show_progress {
            let name = item["src"]
                .as_str()
                .and_then(|src| Path::new(src).file_name())
                .map(|name| name.to_string_lossy().into_owned())
                .unwrap_or_default();
            if let Some(reason) = host(BatchEffect {
                progress: Some(Progress {
                    done: (index + 1) as u32,
                    total: total as u32,
                    name,
                }),
                ..Default::default()
            })?
            .failure
            {
                return Err(Error::from_reason(reason));
            }
        }
        if item["status"] == "blocked" {
            continue;
        }
        let request: std::result::Result<MoveRequest, _> = serde_json::from_value(item.clone());
        journal["items"][index]["status"] = "moving".into();
        store_document(receipt, journal)?;
        let attempted = match request {
            Ok(request) => relocate(&request, guards, trash_available, host, |patch| {
                apply_patch(&mut journal["items"][index], patch)?;
                store_document(receipt, journal)?;
                Ok(())
            }),
            Err(_) => Err("凭据缺少来源文件信息".into()),
        };

        let item = &mut journal["items"][index];
        match attempted {
            Ok(placed) => {
                item["status"] = item["result"].clone();
                item["placed"] = serde_json::to_value(placed)
                    .map_err(|error| Error::from_reason(error.to_string()))?;
            }
            Err(reason) => {
                let status = outcome(item, guards);
                item["status"] = if status == "interrupted" {
                    "failed"
                } else {
                    status
                }
                .into();
                item["reason"] = reason.into();
            }
        }
        store_document(receipt, journal)?;
    }
    Ok(())
}

fn report(items: &[Value], fatal: Option<String>, csv_error: bool) -> BatchReport {
    let mut report = BatchReport {
        fatal,
        csv_error,
        ..Default::default()
    };
    for item in items {
        let status = item["status"].as_str().unwrap_or_default();
        if moved(status) {
            let src = item["src"].as_str().unwrap_or_default().to_owned();
            report.completed.push(src.clone());
            if report.moved.len() < 12 {
                report.moved.push(ArchivedFile {
                    src,
                    dst: item["dst"].as_str().unwrap_or_default().to_owned(),
                });
            }
        } else {
            report.failed += 1;
            report.blocked |= status == "blocked";
            if report.failed == 1 {
                report.reason = item["reason"].as_str().map(str::to_owned);
            }
        }
    }
    report
}

#[napi]
pub fn execute_archive<'env>(
    env: &'env Env,
    dir: String,
    file: String,
    created_at: String,
    plans: String,
    guards: Guards,
    trash_available: bool,
    show_progress: bool,
    host: Host<BatchEffect, HostReply>,
) -> Result<Object<'env>> {
    worker::run(env, move || {
        let plans: Vec<Value> =
            serde_json::from_str(&plans).map_err(|_| Error::from_reason("归档清单无效"))?;
        let items: Vec<_> = plans.iter().map(journal_item).collect::<Result<_>>()?;
        let receipt = receipt_path(&dir, &file)?;
        check_directory(Path::new(&dir), &guards)?;
        let mut journal = json!({ "version": 2, "created_at": created_at, "items": items });
        store_document(receipt, &journal)?;
        let mut invoke = |effect| block_on(async { host.call_async_catch(effect).await?.await });
        let fatal = perform(
            receipt,
            &mut journal,
            &guards,
            trash_available,
            show_progress,
            &mut invoke,
        )
        .err()
        .map(|error| error.reason);
        let items = journal["items"].as_array().expect("initialized receipt");
        let csv_error = fatal.is_none() && store_csv(receipt, items).is_err();
        Ok(report(items, fatal, csv_error))
    })
}
