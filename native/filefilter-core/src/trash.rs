use std::fs;
use std::io;
use std::path::Path;

use futures::executor::block_on;
use napi::{Env, Error, Result, bindgen_prelude::Object};
use napi_derive::napi;
use serde_json::json;

use crate::batch::{BatchEffect, HostReply, reason, retire};
use crate::fingerprint::{
    Fingerprint, Guards, absolute_path, check_directory, snapshot, system_error,
};
use crate::receipts::{receipt_path, store_csv, store_document, trash_location};
use crate::worker::{self, Host};

#[napi(object)]
pub struct TrashRequest {
    pub dir: String,
    pub file: String,
    pub created_at: String,
    pub paths: Vec<String>,
    pub watch: Vec<String>,
    pub guards: Guards,
    pub maintenance: bool,
}

#[napi(object, object_from_js = false)]
#[derive(Default)]
pub struct TrashReport {
    pub completed: Vec<String>,
    pub failed: u32,
    pub removed_ds: u32,
    pub removed_dirs: u32,
    pub csv_error: bool,
    pub fatal: Option<String>,
}

fn ready(source: &str, request: &TrashRequest, guards: &Guards) -> Result<Fingerprint> {
    let path = absolute_path(source).ok_or_else(|| Error::from_reason("UNSAFE_PATH"))?;
    check_directory(path.parent().expect("absolute filename"), &request.guards)?;
    let metadata = fs::symlink_metadata(path).map_err(system_error)?;
    if metadata.is_dir()
        && request
            .watch
            .iter()
            .any(|root| Path::new(root).starts_with(path))
    {
        return Err(Error::from_reason("TRASH_WATCH_DIR"));
    }
    if request.maintenance {
        let permitted = if metadata.is_dir() {
            fs::read_dir(path).map_err(system_error)?.next().is_none()
        } else {
            metadata.is_file() && path.file_name().is_some_and(|name| name == ".DS_Store")
        };
        if !permitted {
            return Err(Error::from_reason("MAINTENANCE_CHANGED"));
        }
    }
    snapshot(path, guards)
}

#[napi]
pub fn execute_trash<'env>(
    env: &'env Env,
    request: TrashRequest,
    host: Host<BatchEffect, HostReply>,
) -> Result<Object<'env>> {
    worker::run(env, move || {
        let file = receipt_path(&request.dir, &request.file)?;
        check_directory(Path::new(&request.dir), &request.guards)?;
        let kind = if request.maintenance {
            "maintenance"
        } else {
            "trash"
        };
        let items: Vec<_> = request
            .paths
            .iter()
            .map(|path| {
                json!({
                    "src": path, "dst": "macOS 废纸篓", "status": "queued", "bytes": 0, "kind": kind
                })
            })
            .collect();
        let mut journal = json!({ "version": 2, "created_at": request.created_at, "items": items });
        store_document(file, &journal)?;
        let mut host = |effect| block_on(async { host.call_async_catch(effect).await?.await });
        let empty_guards = Guards {
            skip_suffix: None,
            skip_ext: None,
        };
        let guards = if request.maintenance {
            &empty_guards
        } else {
            &request.guards
        };
        let mut report = TrashReport::default();
        for (index, source) in request.paths.iter().enumerate() {
            let attempted = match ready(source, &request, guards) {
                Err(error) => Err(reason(error, &mut host)),
                Ok(from) => {
                    journal["items"][index]["from"] = json!(&from);
                    journal["items"][index]["bytes"] = from.bytes.into();
                    journal["items"][index]["status"] = "trashing".into();
                    if let Err(error) = store_document(file, &journal) {
                        report.fatal = Some(error.reason);
                        break;
                    }
                    match ready(source, &request, guards) {
                        Ok(current) if current.sig == from.sig => {
                            retire(source.clone(), &mut host).map(|location| (from, location))
                        }
                        Ok(_) => Err(reason(Error::from_reason("FILE_CHANGED"), &mut host)),
                        Err(error) => Err(reason(error, &mut host)),
                    }
                }
            };

            let item = &mut journal["items"][index];
            match attempted {
                Ok((from, location)) => {
                    item["status"] = if request.maintenance {
                        "maintenance_trashed"
                    } else {
                        "trashed"
                    }
                    .into();
                    if let Some(destination) = location.as_deref().and_then(trash_location) {
                        if let Ok(placed) = snapshot(destination, guards) {
                            if placed.sig == from.sig {
                                item["dst"] = json!(destination);
                                item["placed"] = json!(placed);
                            }
                        }
                    }
                    report.completed.push(source.clone());
                    if request.maintenance {
                        if from.dir {
                            report.removed_dirs += 1;
                        } else {
                            report.removed_ds += 1;
                        }
                    }
                }
                Err(error) => {
                    let missing = fs::symlink_metadata(source)
                        .is_err_and(|e| e.kind() == io::ErrorKind::NotFound);
                    item["status"] = if item["status"] == "trashing" && missing {
                        "interrupted"
                    } else {
                        "failed"
                    }
                    .into();
                    item["reason"] = error.into();
                    report.failed += 1;
                }
            }
            if let Err(error) = store_document(file, &journal) {
                report.fatal = Some(error.reason);
                break;
            }
        }
        report.csv_error = report.fatal.is_none()
            && store_csv(
                file,
                journal["items"].as_array().expect("initialized receipt"),
            )
            .is_err();
        Ok(report)
    })
}
