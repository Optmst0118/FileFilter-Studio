use std::cmp::Ordering;

use napi::bindgen_prelude::Float64Array;
use napi_derive::napi;

#[napi(object, object_to_js = false)]
pub struct Example {
    pub key: String,
    pub name: String,
    pub vector: Option<Float64Array>,
    pub has_content: bool,
}

#[napi(object, object_to_js = false)]
pub struct Candidate {
    pub dir: String,
    pub folder: String,
    pub profile: Float64Array,
    pub examples: Vec<Example>,
}

#[napi(object, object_from_js = false)]
pub struct Evidence {
    pub key: String,
    pub name: String,
    pub score: f64,
}

#[napi(object, object_from_js = false)]
pub struct Score {
    pub dir: String,
    pub folder: String,
    pub sim: f64,
    pub full: f64,
    pub nm: f64,
    pub baseline: f64,
    pub example: Option<Evidence>,
    pub example_used: bool,
}

fn dot(left: Option<&[f64]>, right: Option<&[f64]>) -> f64 {
    match (left, right) {
        (Some(a), Some(b)) if a.len() == b.len() => a.iter().zip(b).map(|(a, b)| a * b).sum(),
        _ => 0.0,
    }
}

#[napi]
pub fn rank_semantic_profiles(
    name: Option<Float64Array>,
    content: Option<Float64Array>,
    has_content: bool,
    candidates: Vec<Candidate>,
) -> Vec<Score> {
    let name = name.as_deref();
    let content = content.as_deref();
    let weight = if has_content && content.is_some() {
        0.6
    } else {
        0.0
    };
    let mut scores = Vec::with_capacity(candidates.len());

    for candidate in candidates {
        let full = dot(content, Some(&candidate.profile));
        let nm = dot(name, Some(&candidate.profile));
        let baseline = weight * full + (1.0 - weight) * nm;
        let mut example: Option<Evidence> = None;
        for sample in candidate.examples {
            let query = if sample.has_content {
                content.or(name)
            } else {
                name.or(content)
            };
            let score = dot(query, sample.vector.as_deref());
            if example.as_ref().is_none_or(|current| score > current.score) {
                example = Some(Evidence {
                    key: sample.key,
                    name: sample.name,
                    score,
                });
            }
        }
        let combined = example
            .as_ref()
            .filter(|evidence| evidence.score >= 0.55)
            .map_or(baseline, |evidence| 0.35 * baseline + 0.65 * evidence.score);
        let sim = baseline.max(combined);
        scores.push(Score {
            dir: candidate.dir,
            folder: candidate.folder,
            sim,
            full,
            nm,
            baseline,
            example,
            example_used: sim > baseline + 0.001,
        });
    }

    scores.sort_by(|a, b| b.sim.partial_cmp(&a.sim).unwrap_or(Ordering::Equal));
    scores
}
