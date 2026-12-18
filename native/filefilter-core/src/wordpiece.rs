use std::collections::HashMap;
use std::fs;
use std::path::Path;

use napi::{Error, Result};
use regex::Regex;
use serde::Deserialize;
use tokenizers::{Model, models::wordpiece::WordPiece};
use unicode_normalization::UnicodeNormalization;

const MAX_CHARS: usize = 1400;
const MAX_TOKENS: usize = 512;

#[derive(Deserialize)]
struct AddedToken {
    id: u32,
    content: String,
}

#[derive(Deserialize)]
struct Asset {
    model: WordPiece,
    added_tokens: Vec<AddedToken>,
}

pub(crate) struct MiniLmTokenizer {
    model: WordPiece,
    specials: HashMap<String, u32>,
    added_tokens: Regex,
    controls: Regex,
    words: Regex,
    start_id: u32,
    end_id: u32,
}

fn error(cause: impl std::fmt::Display) -> Error {
    Error::from_reason(format!("MODEL_FAILED: {cause}"))
}

impl MiniLmTokenizer {
    pub(crate) fn load(file: &Path) -> Result<Self> {
        let bytes = fs::read(file).map_err(error)?;
        let asset: Asset = serde_json::from_slice(&bytes).map_err(error)?;
        let expression = asset
            .added_tokens
            .iter()
            .map(|token| regex::escape(&token.content))
            .collect::<Vec<_>>()
            .join("|");
        let specials: HashMap<_, _> = asset
            .added_tokens
            .into_iter()
            .map(|token| (token.content, token.id))
            .collect();
        let start_id = *specials
            .get("[CLS]")
            .ok_or_else(|| error("missing sentence start token"))?;
        let end_id = *specials
            .get("[SEP]")
            .ok_or_else(|| error("missing sentence end token"))?;
        Ok(Self {
            model: asset.model,
            specials,
            added_tokens: Regex::new(&expression).map_err(error)?,
            controls: Regex::new(r"[\p{Cc}\p{Cf}\p{Co}\x{FFFD}&&[^\t\n\r]]")
                .expect("fixed control categories"),
            words: Regex::new(r"[^\s\p{P}!-/:-@\[-\x{60}{-~]+|[\p{P}!-/:-@\[-\x{60}{-~]")
                .expect("fixed BERT separators"),
            start_id,
            end_id,
        })
    }

    fn normalize(&self, section: &str) -> String {
        let cleaned = self.controls.replace_all(section, "");
        let mut separated = String::with_capacity(cleaned.len());
        for ch in cleaned.chars() {
            // The previous tokenizer indexes UTF-16 code units. Only BMP CJK
            // characters are individually separated in the existing cache.
            if matches!(ch, '\u{3400}'..='\u{4DBF}' | '\u{4E00}'..='\u{9FFF}' | '\u{F900}'..='\u{FAFF}')
            {
                separated.push(' ');
                separated.push(ch);
                separated.push(' ');
            } else {
                separated.push(ch);
            }
        }
        // Match the previous narrow accent removal. Combining marks in
        // Japanese and other scripts stay available to the WordPiece model.
        separated
            .to_lowercase()
            .nfd()
            .filter(|ch| !matches!(ch, '\u{300}'..='\u{36F}'))
            .collect()
    }

    fn add_section(&self, section: &str, ids: &mut Vec<i64>) -> Result<()> {
        let normalized = self.normalize(section);
        for word in self.words.find_iter(&normalized) {
            if ids.len() >= MAX_TOKENS {
                break;
            }
            let tokens = self.model.tokenize(word.as_str()).map_err(error)?;
            ids.extend(tokens.into_iter().map(|token| i64::from(token.id)));
        }
        Ok(())
    }

    pub(crate) fn encode(&self, text: &str) -> Result<Vec<i64>> {
        let shortened = if text.len() > MAX_CHARS {
            String::from_utf16_lossy(&text.encode_utf16().take(MAX_CHARS).collect::<Vec<_>>())
        } else {
            text.to_owned()
        };
        let mut ids = vec![i64::from(self.start_id)];
        let mut end = 0;
        for token in self.added_tokens.find_iter(&shortened) {
            self.add_section(&shortened[end..token.start()], &mut ids)?;
            ids.push(i64::from(self.specials[token.as_str()]));
            end = token.end();
            if ids.len() >= MAX_TOKENS {
                break;
            }
        }
        if ids.len() < MAX_TOKENS {
            self.add_section(&shortened[end..], &mut ids)?;
        }
        ids.push(i64::from(self.end_id));
        ids.truncate(MAX_TOKENS);
        Ok(ids)
    }
}
