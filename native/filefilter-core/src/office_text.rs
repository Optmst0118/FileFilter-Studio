use std::fs::File;
use std::io::{self, Read};

use quick_xml::{Reader, events::Event};
use zip::ZipArchive;

use crate::document_text::{decode_reference, strip_tags};

const MEMBER_LIMIT: u64 = 32 << 20;

#[derive(Default)]
struct XmlNode {
    name: Vec<u8>,
    value: String,
    cell_type: Option<String>,
    children: Vec<XmlNode>,
}

impl XmlNode {
    fn matches(&self, tag: &[u8]) -> bool {
        self.name == tag
    }

    fn nested<'a>(&'a self, tag: &'a [u8], out: &mut Vec<&'a XmlNode>) {
        for child in &self.children {
            if child.matches(tag) {
                out.push(child);
            } else {
                child.nested(tag, out);
            }
        }
    }

    fn elements<'a>(&'a self, tag: &'a [u8]) -> Vec<&'a XmlNode> {
        let mut out = Vec::new();
        self.nested(tag, &mut out);
        out
    }

    fn runs(&self) -> String {
        self.elements(b"t")
            .into_iter()
            .map(|node| node.value.as_str())
            .collect()
    }
}

fn node(start: &quick_xml::events::BytesStart<'_>) -> XmlNode {
    let mut value = XmlNode {
        name: start.local_name().as_ref().to_vec(),
        ..Default::default()
    };
    if value.matches(b"c") {
        value.cell_type = start
            .attributes()
            .flatten()
            .find(|a| a.key.as_ref() == b"t")
            .map(|a| String::from_utf8_lossy(&a.value).into_owned());
    }
    value
}

fn parse(xml: &str) -> Option<XmlNode> {
    let mut reader = Reader::from_str(xml);
    let mut stack = vec![XmlNode::default()];
    loop {
        match reader.read_event().ok()? {
            Event::Start(start) => {
                if stack.len() >= 128 {
                    return None;
                }
                stack.push(node(&start));
            }
            Event::Empty(start) => stack.last_mut()?.children.push(node(&start)),
            Event::End(_) => {
                let child = stack.pop()?;
                stack.last_mut()?.children.push(child);
            }
            Event::Text(text) => {
                let leaf = stack.last_mut()?;
                if leaf.matches(b"t") || leaf.matches(b"v") {
                    leaf.value.push_str(&text.xml_content().ok()?);
                }
            }
            Event::CData(data) => {
                let leaf = stack.last_mut()?;
                if leaf.matches(b"t") || leaf.matches(b"v") {
                    leaf.value.push_str(&data.decode().ok()?);
                }
            }
            Event::GeneralRef(reference) => {
                let leaf = stack.last_mut()?;
                if leaf.matches(b"t") || leaf.matches(b"v") {
                    leaf.value
                        .push_str(&decode_reference(&reference.decode().ok()?));
                }
            }
            Event::Eof => return (stack.len() == 1).then(|| stack.pop()).flatten(),
            _ => {}
        }
    }
}

fn member(zip: &mut ZipArchive<File>, name: &str) -> Option<String> {
    let entry = zip.by_name(name).ok()?;
    if entry.size() > MEMBER_LIMIT {
        return None;
    }
    let mut bytes = Vec::new();
    entry.take(MEMBER_LIMIT + 1).read_to_end(&mut bytes).ok()?;
    (bytes.len() as u64 <= MEMBER_LIMIT).then(|| String::from_utf8_lossy(&bytes).into_owned())
}

fn numbered(zip: &ZipArchive<File>, prefix: &str) -> Vec<String> {
    let mut names: Vec<_> = zip
        .file_names()
        .filter_map(|name| {
            let number = name
                .strip_prefix(prefix)?
                .strip_suffix(".xml")?
                .parse::<u32>()
                .ok()?;
            Some((number, name.to_owned()))
        })
        .collect();
    names.sort_unstable();
    names.into_iter().map(|(_, name)| name).collect()
}

fn sheet_cells(tree: &XmlNode, shared: &[String]) -> Vec<String> {
    tree.elements(b"row")
        .into_iter()
        .filter_map(|row| {
            let cells: Vec<_> = row
                .elements(b"c")
                .iter()
                .filter_map(|cell| {
                    let value = cell.elements(b"v").first().map(|node| node.value.as_str());
                    let content = if cell.cell_type.as_deref() == Some("s") {
                        value?
                            .parse::<usize>()
                            .ok()
                            .and_then(|index| shared.get(index))
                            .cloned()?
                    } else if let Some(inline) = cell.elements(b"is").first() {
                        inline.runs()
                    } else {
                        value?.to_owned()
                    };
                    (!content.is_empty()).then_some(content)
                })
                .collect();
            (!cells.is_empty()).then(|| cells.join(" | "))
        })
        .take(120)
        .collect()
}

pub(crate) fn office_text(file: File, ext: &str, pages: usize) -> io::Result<String> {
    let mut zip = ZipArchive::new(file)?;
    Ok(match ext {
        ".docx" => member(&mut zip, "word/document.xml")
            .and_then(|xml| parse(&xml))
            .map(|tree| {
                tree.elements(b"p")
                    .into_iter()
                    .map(XmlNode::runs)
                    .filter(|line| !line.is_empty())
                    .collect::<Vec<_>>()
                    .join("\n")
            })
            .unwrap_or_default(),
        ".pptx" => {
            let mut lines = Vec::new();
            for (i, name) in numbered(&zip, "ppt/slides/slide")
                .iter()
                .take(pages.saturating_mul(4).max(2))
                .enumerate()
            {
                let Some(tree) = member(&mut zip, name).and_then(|xml| parse(&xml)) else {
                    continue;
                };
                let parts = tree
                    .elements(b"p")
                    .into_iter()
                    .map(XmlNode::runs)
                    .filter_map(|line| (!line.trim().is_empty()).then(|| line.trim().to_owned()))
                    .collect::<Vec<_>>();
                if !parts.is_empty() {
                    lines.push(format!("[Slide {}] {}", i + 1, parts.join(" — ")));
                }
            }
            lines.join("\n")
        }
        ".xlsx" | ".xlsm" => {
            let shared = member(&mut zip, "xl/sharedStrings.xml")
                .and_then(|xml| parse(&xml))
                .map(|tree| {
                    tree.elements(b"si")
                        .into_iter()
                        .map(XmlNode::runs)
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default();
            let mut lines = Vec::new();
            for (i, name) in numbered(&zip, "xl/worksheets/sheet")
                .iter()
                .take(4)
                .enumerate()
            {
                let Some(tree) = member(&mut zip, name).and_then(|xml| parse(&xml)) else {
                    continue;
                };
                let rows = sheet_cells(&tree, &shared);
                if !rows.is_empty() {
                    lines.push(format!("[Sheet {}]", i + 1));
                    lines.extend(rows);
                }
            }
            lines.join("\n")
        }
        ".ods" => member(&mut zip, "content.xml")
            .map(|xml| {
                let paragraphs =
                    regex::Regex::new(r"<text:p[^>]*>").expect("valid ODS paragraph tags");
                strip_tags(&paragraphs.replace_all(&xml, "\n"))
            })
            .unwrap_or_default(),
        _ => ["index.xml", "Index/index.xml", "QuickLook/index.xml"]
            .iter()
            .filter_map(|name| member(&mut zip, name))
            .map(|xml| strip_tags(&xml))
            .find(|text| text.encode_utf16().count() > 20)
            .unwrap_or_default(),
    })
}
