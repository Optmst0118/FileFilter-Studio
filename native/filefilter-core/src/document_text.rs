use std::fs::{File, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom};
use std::os::unix::fs::OpenOptionsExt;
use std::path::Path;
use std::process::{Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

use regex::{Captures, Regex};

use crate::apple_text::{image_text, pdf_text};
use crate::office_text::office_text;
use crate::text_kinds::{IMAGES, OFFICE, PLAIN, TEXTUTIL, extension, sensitive};

const READ_CAP: u64 = 256 * 1024;
const CONVERT_CAP: u64 = 16 << 20;

pub(crate) fn decode_reference(reference: &str) -> String {
    match reference {
        "amp" => "&".into(),
        "lt" => "<".into(),
        "gt" => ">".into(),
        "quot" => "\"".into(),
        "apos" => "'".into(),
        "nbsp" => " ".into(),
        _ => {
            let numeric = if let Some(hex) = reference.strip_prefix("#x") {
                u32::from_str_radix(hex, 16).ok()
            } else {
                reference
                    .strip_prefix('#')
                    .and_then(|number| number.parse().ok())
            };
            numeric
                .and_then(char::from_u32)
                .map_or_else(|| format!("&{reference};"), |ch| ch.to_string())
        }
    }
}

pub(crate) fn strip_tags(text: &str) -> String {
    let hidden = Regex::new(r"(?is)<script\b[^>]*>.*?</script>|<style\b[^>]*>.*?</style>").unwrap();
    let tags = Regex::new(r"<[^>]+>").unwrap();
    let entities = Regex::new(r"&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos|nbsp);").unwrap();
    let horizontal = Regex::new(r"[ \t]+").unwrap();
    let blank_lines = Regex::new(r"\n{3,}").unwrap();
    let clean = hidden.replace_all(text, " ");
    let clean = tags.replace_all(&clean, " ");
    let clean = entities.replace_all(&clean, |m: &Captures<'_>| decode_reference(&m[1]));
    let clean = horizontal.replace_all(&clean, " ");
    blank_lines.replace_all(&clean, "\n\n").trim().to_owned()
}

fn read_capped(file: &mut File) -> io::Result<String> {
    file.seek(SeekFrom::Start(0))?;
    let mut bytes = Vec::new();
    file.take(READ_CAP).read_to_end(&mut bytes)?;
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

fn textutil(file: &mut File, format: &str) -> io::Result<String> {
    file.seek(SeekFrom::Start(0))?;
    let mut child = Command::new("/usr/bin/textutil")
        .args([
            "-stdin", "-format", format, "-stdout", "-convert", "txt", "-noload", "-nostore",
        ])
        .stdin(Stdio::from(file.try_clone()?))
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()?;
    let stdout = child.stdout.take().expect("configured stdout");
    let reader = thread::spawn(move || {
        let mut bytes = Vec::new();
        stdout.take(CONVERT_CAP + 1).read_to_end(&mut bytes)?;
        if bytes.len() as u64 > CONVERT_CAP {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "textutil output too large",
            ));
        }
        Ok(bytes)
    });
    let until = Instant::now() + Duration::from_secs(30);
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Ok(status),
            Ok(None) if Instant::now() < until => thread::sleep(Duration::from_millis(15)),
            waited => {
                let _ = child.kill();
                let _ = child.wait();
                break waited.and_then(|_| Err(io::Error::from(io::ErrorKind::TimedOut)));
            }
        }
    };
    let bytes = reader
        .join()
        .map_err(|_| io::Error::other("textutil output failed"))??;
    if !status?.success() {
        return Ok(String::new());
    }
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

fn rtf_fallback(text: &str) -> String {
    let hex = Regex::new(r"\\'([0-9a-fA-F]{2})").unwrap();
    let unicode = Regex::new(r"\\u(-?\d+)\s?\??").unwrap();
    let control = Regex::new(r"\\[a-zA-Z]+-?\d* ?|[{}]").unwrap();
    let whitespace = Regex::new(r"\s{2,}").unwrap();
    let text = hex.replace_all(text, |m: &Captures<'_>| {
        u8::from_str_radix(&m[1], 16)
            .map(char::from)
            .unwrap_or('\u{fffd}')
            .to_string()
    });
    let text = unicode.replace_all(&text, |m: &Captures<'_>| {
        let value = m[1].parse::<i32>().unwrap_or_default() as u16;
        char::from_u32(u32::from(value))
            .unwrap_or('\u{fffd}')
            .to_string()
    });
    let text = control.replace_all(&text, " ");
    whitespace.replace_all(&text, " ").trim().to_owned()
}

fn legacy_text(file: &mut File, ext: &str) -> io::Result<String> {
    let format = if ext == ".htm" { "html" } else { &ext[1..] };
    if format == "html" {
        let cleaned = strip_tags(&read_capped(file)?);
        if !cleaned.is_empty() && !cleaned.contains('\u{fffd}') {
            return Ok(cleaned);
        }
    }
    let converted = textutil(file, format)?;
    if format == "rtf" && converted.trim().is_empty() {
        return Ok(rtf_fallback(&read_capped(file)?));
    }
    Ok(converted)
}

pub(crate) fn extract(path: &Path, limit: usize, pages: usize) -> io::Result<String> {
    if sensitive(path) || limit == 0 || !path.is_absolute() {
        return Ok(String::new());
    }
    let ext = extension(path);
    let kind = ext.as_str();
    let image = IMAGES.contains(&kind);
    let office = OFFICE.contains(&kind);
    let legacy = TEXTUTIL.contains(&kind);
    let plain = PLAIN.contains(&kind);
    if kind != ".pdf" && !(image || office || legacy || plain) {
        return Ok(String::new());
    }
    // An item may have been evicted while waiting in the OCR queue.
    #[cfg(target_os = "macos")]
    {
        use std::os::macos::fs::MetadataExt;
        use std::os::unix::fs::MetadataExt as UnixMetadata;
        let meta = std::fs::symlink_metadata(path)?;
        if !meta.is_file() || meta.st_flags() & 0x4000_0000 != 0
            || (meta.len() > 0 && UnixMetadata::blocks(&meta) == 0)
        {
            return Ok(String::new());
        }
    }
    let mut file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    if !file.metadata()?.is_file() {
        return Ok(String::new());
    }

    let raw = if kind == ".pdf" || image {
        let mut bytes = Vec::new();
        file.read_to_end(&mut bytes)?;
        if kind == ".pdf" {
            pdf_text(&bytes, pages)
        } else {
            image_text(&bytes)
        }
    } else if office {
        office_text(file, kind, pages)?
    } else if legacy {
        legacy_text(&mut file, kind)?
    } else {
        read_capped(&mut file)?
    };
    let before_newline = Regex::new(r"\s+\n").unwrap();
    let normalized = before_newline.replace_all(&raw, "\n");
    let trimmed = normalized.trim();
    let mut units = 0;
    let mut end = 0;
    for (index, ch) in trimmed.char_indices() {
        units += ch.len_utf16();
        if units > limit {
            break;
        }
        end = index + ch.len_utf8();
    }
    Ok(trimmed[..end].to_owned())
}
