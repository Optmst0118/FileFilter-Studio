use std::collections::HashSet;

use napi::{Error, Result, Status};
use napi_derive::napi;
use serde::{Deserialize, Serialize};
use serde_json::Value;

const BEST_MARGIN: f64 = 1.3;

#[derive(Deserialize)]
struct Profile {
    code: String,
    name: String,
    scale: f64,
    synthetic: bool,
    kws: Vec<Keyword>,
}

#[derive(Deserialize)]
struct Keyword {
    k: String,
    kind: String,
    w: f64,
    df: f64,
    eff: f64,
    needle: String,
    sec: String,
    week: Value,
    src: String,
    line: String,
}

struct Hit<'a> {
    keyword: &'a Keyword,
    count: usize,
    chars: usize,
    subsumed: bool,
}

#[derive(Serialize)]
struct Evidence<'a> {
    k: &'a str,
    kind: &'a str,
    w: f64,
    df: f64,
    n: usize,
    gain: f64,
    sec: &'a str,
    week: &'a Value,
    src: &'a str,
    line: &'a str,
    subsumed: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Candidate<'a> {
    code: &'a str,
    name: &'a str,
    score: f64,
    core: f64,
    decisive: bool,
    has_code: bool,
    count: usize,
    threshold: f64,
    scale: f64,
    synthetic: bool,
    evidence: Vec<Evidence<'a>>,
}

#[derive(Serialize)]
struct RunnerUp<'a> {
    code: &'a str,
    name: &'a str,
    score: f64,
}

#[derive(Serialize)]
struct Explanation<'a> {
    code: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    name: Option<&'a str>,
    score: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    core: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    threshold: Option<f64>,
    second: Option<RunnerUp<'a>>,
    accepted: bool,
    reason: &'static str,
    evidence: &'a [Evidence<'a>],
    rows: &'a [Candidate<'a>],
}

fn code_runs(hay: &str) -> HashSet<&str> {
    hay.split(|c: char| !c.is_ascii_digit())
        .flat_map(|digits| digits.as_bytes().chunks(9))
        .filter(|part| part.len() >= 6)
        .map(|part| {
            std::str::from_utf8(part)
                .unwrap_or_default()
                .trim_start_matches('0')
        })
        .filter(|code| code.len() >= 5)
        .collect()
}

fn round_score(value: f64) -> f64 {
    let cents = value * 100.0;
    let lower = cents.floor();
    let rounded = if cents - lower >= 0.5 {
        lower + 1.0
    } else {
        lower
    };
    rounded / 100.0
}

fn score_words<'a>(profile: &'a Profile, hay: &str, runs: &HashSet<&str>) -> Vec<Evidence<'a>> {
    let mut hits: Vec<_> = profile
        .kws
        .iter()
        .filter_map(|keyword| {
            let count =
                if keyword.kind == "code" && runs.contains(keyword.k.trim_start_matches('0')) {
                    1
                } else {
                    hay.matches(&keyword.needle).count()
                };
            (count > 0).then(|| Hit {
                keyword,
                count,
                chars: keyword.k.encode_utf16().count(),
                subsumed: false,
            })
        })
        .collect();

    // Visit longer matches first, but preserve the source order for equal-length keywords.
    let mut by_length: Vec<_> = (0..hits.len()).collect();
    by_length.sort_by_key(|&index| std::cmp::Reverse(hits[index].chars));
    for (i, &index) in by_length.iter().enumerate() {
        let longer = format!(" {} ", hits[index].keyword.k);
        for &shorter in &by_length[i + 1..] {
            if longer.contains(&format!(" {} ", hits[shorter].keyword.k)) {
                hits[shorter].subsumed = true;
            }
        }
    }

    let mut evidence: Vec<_> = hits
        .into_iter()
        .map(|hit| {
            let word = hit.keyword;
            let gain = if hit.subsumed {
                0.0
            } else {
                word.eff * (1.0 + 0.25 * (hit.count.min(5) - 1) as f64)
            };
            Evidence {
                k: &word.k,
                kind: &word.kind,
                w: word.w,
                df: word.df,
                n: hit.count,
                gain: round_score(gain),
                sec: &word.sec,
                week: &word.week,
                src: &word.src,
                line: &word.line,
                subsumed: hit.subsumed,
            }
        })
        .collect();
    evidence.sort_by(|a, b| b.gain.total_cmp(&a.gain).then(b.w.total_cmp(&a.w)));
    evidence
}

fn course_candidate<'a>(
    profile: &'a Profile,
    hay: &str,
    runs: &HashSet<&str>,
    threshold: f64,
    filename: bool,
) -> Option<Candidate<'a>> {
    let mut evidence = score_words(profile, hay, runs);
    if evidence.is_empty() {
        return None;
    }
    let score = evidence.iter().fold(0.0, |total, word| total + word.gain);
    let core = evidence
        .iter()
        .filter(|word| {
            matches!(
                word.kind,
                "code"
                    | "title"
                    | "title_phrase"
                    | "topic"
                    | "topic_phrase"
                    | "desc"
                    | "desc_phrase"
            )
        })
        .fold(0.0, |total, word| total + word.gain);
    let mut positive = evidence.iter().filter(|word| word.gain > 0.0);
    let decisive = positive.clone().any(|word| {
        matches!(word.kind, "code" | "title" | "title_phrase")
            || word.k.contains(' ')
            || (word.df == 1.0 && word.k.encode_utf16().count() <= 3 && word.w >= 3.5)
    });
    let count = positive.clone().count();
    let has_code = positive.any(|word| word.kind == "code");
    evidence.truncate(10);
    Some(Candidate {
        code: &profile.code,
        name: &profile.name,
        score: round_score(score),
        core: round_score(core),
        decisive,
        has_code,
        count,
        threshold: round_score(threshold * profile.scale * if filename { 0.85 } else { 1.0 }),
        scale: profile.scale,
        synthetic: profile.synthetic,
        evidence,
    })
}

fn decision<'a>(rows: &'a [Candidate<'a>], loosen: bool) -> Explanation<'a> {
    let mut decisive = rows.iter().filter(|row| row.decisive);
    let best_decisive = decisive.next();
    let runner_up = decisive.next();
    let Some(best) = best_decisive.or(rows.first()) else {
        return Explanation {
            code: None,
            name: None,
            score: 0.0,
            core: None,
            threshold: None,
            second: None,
            accepted: false,
            reason: "no-keyword",
            evidence: &[],
            rows: &[],
        };
    };
    let reason = if best_decisive.is_none() {
        let specific = best
            .evidence
            .iter()
            .find(|word| word.gain > 0.0)
            .is_some_and(|word| word.df == 1.0 && (best.count >= 2 || word.w >= 4.5));
        if loosen && specific && best.score >= best.threshold * 0.6 {
            "ok"
        } else if best.count < 2 {
            "single-keyword"
        } else {
            "no-phrase"
        }
    } else if best.score < best.threshold {
        "below-threshold"
    } else if best.core < best.threshold * 0.55 {
        "weak-core"
    } else if !best.has_code && runner_up.is_some_and(|row| best.score < row.score * BEST_MARGIN) {
        "ambiguous"
    } else {
        "ok"
    };
    Explanation {
        code: Some(best.code),
        name: Some(best.name),
        score: best.score,
        core: Some(best.core),
        threshold: Some(best.threshold),
        second: runner_up.map(|row| RunnerUp {
            code: row.code,
            name: row.name,
            score: row.score,
        }),
        accepted: reason == "ok",
        reason,
        evidence: &best.evidence,
        rows: &rows[..rows.len().min(5)],
    }
}

#[napi]
pub struct CourseLexicon {
    profiles: Vec<Profile>,
}

#[napi]
impl CourseLexicon {
    #[napi(constructor)]
    pub fn new(profiles: String) -> Result<Self> {
        serde_json::from_str(&profiles)
            .map(|profiles| Self { profiles })
            .map_err(|error| Error::new(Status::InvalidArg, error.to_string()))
    }

    #[napi]
    pub fn explain(
        &self,
        normalized: String,
        threshold: f64,
        filename: bool,
        loosen: bool,
    ) -> Result<String> {
        let hay = format!(" {normalized} ");
        let runs = code_runs(&hay);
        let mut rows: Vec<_> = self
            .profiles
            .iter()
            .filter_map(|profile| course_candidate(profile, &hay, &runs, threshold, filename))
            .collect();
        rows.sort_by(|a, b| b.score.total_cmp(&a.score));
        serde_json::to_string(&decision(&rows, loosen))
            .map_err(|error| Error::new(Status::GenericFailure, error.to_string()))
    }
}
