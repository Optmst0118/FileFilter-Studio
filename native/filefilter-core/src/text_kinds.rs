use std::ffi::OsStr;
use std::path::Path;
use std::sync::OnceLock;

use regex::Regex;
pub(crate) const SENSITIVE: &[&str] = &[
    ".env",
    ".json",
    ".jsonc",
    ".json5",
    ".geojson",
    ".yaml",
    ".yml",
    ".toml",
    ".ini",
    ".cfg",
    ".conf",
    ".config",
    ".properties",
    ".plist",
    ".pem",
    ".key",
    ".pub",
    ".p12",
    ".pfx",
    ".crt",
    ".cer",
    ".jks",
    ".keystore",
    ".kdbx",
    ".mobileconfig",
    ".ovpn",
    ".tfvars",
    ".tfstate",
    ".log",
];
pub(crate) const IMAGES: &[&str] = &[
    ".png", ".jpg", ".jpeg", ".tif", ".tiff", ".bmp", ".heic", ".webp", ".gif",
];
pub(crate) const OFFICE: &[&str] = &[".docx", ".pptx", ".xlsx", ".xlsm", ".ods", ".pages", ".key"];
pub(crate) const TEXTUTIL: &[&str] = &[".doc", ".rtf", ".odt", ".html", ".htm", ".webarchive"];
pub(crate) const PLAIN: &[&str] = &[
    ".txt",
    ".md",
    ".markdown",
    ".mdown",
    ".csv",
    ".tsv",
    ".srt",
    ".vtt",
    ".ass",
    ".ssa",
    ".ipynb",
    ".tex",
    ".bib",
    ".rst",
    ".adoc",
    ".py",
    ".pyw",
    ".js",
    ".mjs",
    ".cjs",
    ".ts",
    ".tsx",
    ".jsx",
    ".c",
    ".h",
    ".cpp",
    ".cc",
    ".hpp",
    ".m",
    ".mm",
    ".java",
    ".kt",
    ".kts",
    ".swift",
    ".rs",
    ".go",
    ".rb",
    ".php",
    ".pl",
    ".sh",
    ".bash",
    ".zsh",
    ".fish",
    ".sql",
    ".r",
    ".jl",
    ".lua",
    ".vue",
    ".dart",
    ".ino",
    ".css",
    ".scss",
    ".less",
    ".groovy",
    ".ps1",
    ".bat",
];

pub(crate) fn extension(path: &Path) -> String {
    path.extension()
        .and_then(OsStr::to_str)
        .map_or_else(String::new, |value| format!(".{}", value.to_lowercase()))
}

pub(crate) fn sensitive(path: &Path) -> bool {
    static NAME: OnceLock<Regex> = OnceLock::new();
    let name = path
        .file_name()
        .unwrap_or_default()
        .to_string_lossy()
        .to_lowercase();
    SENSITIVE.contains(&extension(path).as_str()) || NAME.get_or_init(|| {
        Regex::new(r"^(?:\.|id_(?:rsa|ed25519|ecdsa|dsa)(?:\.|$))|(?:^|[_. -])(?:credentials?|secrets?|passwords?|tokens?|config|settings|known_hosts|authorized_keys|api[_-]?keys?)(?:[_. -]|$)")
            .expect("valid private filename pattern")
    }).is_match(&name)
}
