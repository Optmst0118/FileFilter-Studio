use std::path::Path;

use napi_derive::napi;

use crate::text_kinds::{IMAGES, OFFICE, PLAIN, TEXTUTIL, sensitive};

#[napi(object, object_from_js = false)]
pub struct TextKinds {
    pub images: Vec<String>,
    pub office: Vec<String>,
    pub plain: Vec<String>,
    pub textutil: Vec<String>,
}

#[napi]
pub fn text_kinds() -> TextKinds {
    let kinds = |values: &[&str]| values.iter().map(|value| (*value).to_owned()).collect();
    TextKinds {
        images: kinds(IMAGES),
        office: kinds(OFFICE),
        plain: kinds(PLAIN),
        textutil: kinds(TEXTUTIL),
    }
}

#[napi]
pub fn sensitive_text_path(path: String) -> bool {
    sensitive(Path::new(&path))
}
