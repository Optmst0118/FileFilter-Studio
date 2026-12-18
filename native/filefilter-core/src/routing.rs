use napi::{Error, Result, Status};
use napi_derive::napi;
use regress::Regex;
use serde::Deserialize;

const SECONDS_PER_DAY: f64 = 86_400.0;

#[derive(Deserialize)]
struct Settings {
    rules: Vec<Rule>,
    staging_days: f64,
    auto_adopt: bool,
}

#[derive(Deserialize)]
struct Rule {
    id: String,
    priority: Option<f64>,
    stage_days: Option<f64>,
    #[serde(default, rename = "match")]
    criteria: MatchCriteria,
}

#[derive(Deserialize, Default)]
struct MatchCriteria {
    ext: Option<Vec<String>>,
    size_min: Option<f64>,
    size_max: Option<f64>,
    name_regex: Option<String>,
    name_any: Option<Vec<String>>,
}

struct MatcherRule {
    id: String,
    stage_days: Option<f64>,
    ext: Option<Vec<String>>,
    size_min: Option<f64>,
    size_max: Option<f64>,
    name_regex: Option<Regex>,
    name_any: Option<Vec<String>>,
}

fn folded(values: Option<Vec<String>>) -> Option<Vec<String>> {
    values.map(|items| {
        items
            .into_iter()
            .map(|value| value.to_lowercase())
            .collect()
    })
}

impl MatcherRule {
    fn from_rule(rule: Rule) -> Result<Self> {
        let criteria = rule.criteria;
        let name_regex = criteria
            .name_regex
            .filter(|pattern| !pattern.is_empty())
            .map(|pattern| Regex::with_flags(&pattern, "i"))
            .transpose()
            .map_err(|_| {
                Error::new(
                    Status::InvalidArg,
                    format!("无法编译规则 {} 的正则表达式", rule.id),
                )
            })?;
        Ok(Self {
            id: rule.id,
            stage_days: rule.stage_days,
            ext: folded(criteria.ext),
            size_min: criteria.size_min,
            size_max: criteria.size_max,
            name_regex,
            name_any: folded(criteria.name_any),
        })
    }

    fn matches(&self, ext: &str, name: &str, utf16: &[u16], size: Option<f64>) -> bool {
        self.ext
            .as_ref()
            .is_none_or(|allowed| allowed.iter().any(|value| value == ext))
            && self.size_min.is_none_or(|min| size.is_some_and(|size| size >= min))
            && self.size_max.is_none_or(|max| size.is_some_and(|size| size <= max))
            && self
                .name_regex
                .as_ref()
                .is_none_or(|pattern| pattern.find_from_ucs2(utf16, 0).next().is_some())
            && self
                .name_any
                .as_ref()
                .is_none_or(|required| required.iter().any(|value| name.contains(value)))
    }
}

#[napi(object)]
pub struct QueueState {
    pub state: String,
    pub days_left: f64,
    pub due_at: Option<f64>,
}

#[napi]
pub struct RoutingPolicy {
    rules: Vec<MatcherRule>,
    staging_days: f64,
    auto_adopt: bool,
}

#[napi]
impl RoutingPolicy {
    #[napi(constructor)]
    pub fn new(settings: String) -> Result<Self> {
        let mut settings: Settings = serde_json::from_str(&settings)
            .map_err(|err| Error::new(Status::InvalidArg, err.to_string()))?;
        // The previous queue used 99 for both missing and zero priority. Stable
        // sorting also keeps the precedence of rules with the same priority.
        let priority = |rule: &Rule| rule.priority.filter(|n| *n != 0.0).unwrap_or(99.0);
        settings
            .rules
            .sort_by(|a, b| priority(a).total_cmp(&priority(b)));
        let rules = settings
            .rules
            .into_iter()
            .map(MatcherRule::from_rule)
            .collect::<Result<_>>()?;
        Ok(Self {
            rules,
            staging_days: settings.staging_days,
            auto_adopt: settings.auto_adopt,
        })
    }

    #[napi]
    pub fn match_rule(&self, name: String, size: Option<f64>) -> Option<String> {
        let lower = name.to_lowercase();
        let ext = lower
            .rsplit_once('.')
            .filter(|(base, _)| !base.is_empty())
            .map_or("", |(_, ext)| ext);
        let utf16: Vec<_> = name.encode_utf16().collect();
        self.rules
            .iter()
            .find(|rule| rule.matches(ext, &lower, &utf16, size))
            .map(|rule| rule.id.clone())
    }

    #[napi]
    pub fn queue_state(
        &self,
        rule_id: String,
        now: f64,
        first_seen: f64,
        assigned: bool,
        suggested: bool,
        ignored_suggestion: bool,
    ) -> QueueState {
        let days = if assigned {
            self.rules
                .iter()
                .find(|rule| rule.id == rule_id)
                .and_then(|rule| rule.stage_days)
                .unwrap_or(self.staging_days)
        } else {
            self.staging_days
        };
        let days_left = days - (now - first_seen) / SECONDS_PER_DAY;
        let state = if assigned {
            if days_left <= 0.0 { "due" } else { "staged" }
        } else if self.auto_adopt && suggested && !ignored_suggestion {
            "adopted"
        } else if days_left <= 0.0 {
            "due_bin"
        } else {
            "manual"
        };
        QueueState {
            state: state.to_owned(),
            days_left,
            due_at: assigned.then_some(first_seen + days * SECONDS_PER_DAY),
        }
    }
}
