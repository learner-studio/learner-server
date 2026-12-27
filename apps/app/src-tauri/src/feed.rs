//! Mastery notifications (the Swift app's Mastery.swift): getMasteryNotifications(since)
//! every 5 minutes, new gains kept in `feed.json` with the cursor and the run ids seen, a
//! click recording `opened` once, through a feedback queue that is saved before it is
//! sent. Positive only: a reading that is not above the one before is never shown.
//! Every step is idempotent: a restart resumes from what is saved, never adds a gain twice,
//! and resends feedback the server may already have (the server dedupes it).

use crate::rpc::{Kind, Rpc};
use chrono::{DateTime, Duration, SecondsFormat, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

pub const FILE: &str = "feed.json";
const PAGE_LIMIT: usize = 50;
const MAX_PAGES: usize = 20;
/// Each query reaches back this far before the cursor (seen ids dedupe it), so a run
/// committed late, or a server clock behind this machine's, is not missed.
const OVERLAP_SECS: i64 = 900;
const SEEN_KEPT: usize = 3000;
const SHOWN_KEPT: usize = 200;

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Gain {
    pub run_id: String,
    pub concept_id: String,
    pub concept_name: String,
    pub percent: i64,
    /// None for a first clear reading.
    pub previous_percent: Option<i64>,
    pub completed_at: String,
    pub quote: Option<String>,
}

impl Gain {
    /// The line the app shows. Gains only, so there is no wording for a drop.
    pub fn line(&self) -> String {
        match self.previous_percent {
            Some(p) => format!("▲ {p}% → {}%", self.percent),
            None => format!("First confident reading: {}%", self.percent),
        }
    }

    /// A gain, or None for anything else (a drop or no change is never shown).
    pub fn parse(o: &Value) -> Option<Gain> {
        let text = |k: &str| o.get(k).and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string);
        let num = |k: &str| o.get(k).and_then(Value::as_f64).map(|n| n.round() as i64);
        let (run_id, concept_id, percent, completed_at) = (text("runId")?, text("conceptId")?, num("percent")?, text("completedAt")?);
        parse_time(&completed_at)?;
        let previous_percent = match o.get("kind").and_then(Value::as_str)? {
            "first_clear" => None,
            "gain" => {
                let p = num("previousPercent")?;
                let delta = o.get("delta").and_then(Value::as_f64)?;
                if delta <= 0.0 || percent <= p {
                    return None;
                }
                Some(p)
            }
            _ => return None,
        };
        Some(Gain {
            concept_name: text("conceptName").unwrap_or_else(|| concept_id.clone()),
            run_id,
            concept_id,
            percent,
            previous_percent,
            completed_at,
            quote: text("quote").map(|q| q.trim().to_string()).filter(|q| !q.is_empty()),
        })
    }
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Action {
    Opened,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Feedback {
    pub run_id: String,
    pub action: Action,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Feed {
    /// The newest completedAt taken, as the server wrote it.
    pub since: Option<String>,
    /// Where showing starts, kept for good: the first run less the reach-back, so an
    /// install does not replay old history.
    pub installed_at: Option<String>,
    pub seen: Vec<String>,
    /// Gains shown in the list, newest first.
    pub shown: Vec<Gain>,
    pub opened: Vec<String>,
    /// Feedback not yet acknowledged by the server, oldest first.
    pub queue: Vec<Feedback>,
    pub baseline: Option<Value>,
}

pub fn parse_time(s: &str) -> Option<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(s).ok().map(|d| d.with_timezone(&Utc))
}

fn iso(t: DateTime<Utc>) -> String {
    t.to_rfc3339_opts(SecondsFormat::Millis, true)
}

impl Feed {
    /// The query's `since`: the cursor (or, before the first answer, the install) less the
    /// reach-back. Sets `installed_at` on the first call.
    pub fn query_since(&mut self, now: DateTime<Utc>) -> String {
        let installed = self.installed_at.as_deref().and_then(parse_time).unwrap_or(now - Duration::seconds(OVERLAP_SECS));
        self.installed_at.get_or_insert_with(|| iso(installed));
        let cursor = self.since.as_deref().and_then(parse_time).unwrap_or(installed + Duration::seconds(OVERLAP_SECS));
        iso(cursor - Duration::seconds(OVERLAP_SECS))
    }

    /// Takes one page (pure). Returns how many gains are new and the newest completedAt text.
    pub fn absorb(&mut self, rows: &[Value]) -> (usize, Option<String>) {
        let installed = self.installed_at.as_deref().and_then(parse_time);
        let mut newest: Option<(DateTime<Utc>, String)> = None;
        let mut added = 0;
        for row in rows {
            let (Some(id), Some(text)) = (row.get("runId").and_then(Value::as_str), row.get("completedAt").and_then(Value::as_str)) else {
                continue;
            };
            let Some(at) = parse_time(text) else { continue };
            if newest.as_ref().is_none_or(|(n, _)| at > *n) {
                newest = Some((at, text.to_string()));
            }
            if self.seen.iter().any(|s| s == id) {
                continue;
            }
            self.seen.push(id.to_string());
            if let Some(g) = Gain::parse(row) {
                if installed.is_none_or(|i| at > i) && !self.opened.contains(&g.run_id) {
                    self.shown.push(g);
                    added += 1;
                }
            }
        }
        self.shown.sort_by(|a, b| parse_time(&b.completed_at).cmp(&parse_time(&a.completed_at)).then(b.run_id.cmp(&a.run_id)));
        self.shown.truncate(SHOWN_KEPT);
        let excess = self.seen.len().saturating_sub(SEEN_KEPT);
        self.seen.drain(..excess);
        if let Some((at, _)) = &newest {
            if self.since.as_deref().and_then(parse_time).is_none_or(|s| *at > s) {
                self.since = newest.as_ref().map(|(_, t)| t.clone());
            }
        }
        (added, newest.map(|(_, t)| t))
    }

    /// A click: `opened`, once per run. True when it queued something.
    pub fn open(&mut self, run_id: &str) -> bool {
        if self.opened.iter().any(|r| r == run_id) || !self.shown.iter().any(|g| g.run_id == run_id) {
            return false;
        }
        self.opened.push(run_id.to_string());
        self.queue.push(Feedback { run_id: run_id.to_string(), action: Action::Opened });
        true
    }
}

/// The feed job's IO: queued feedback first, then the new gains page by page, then the
/// baselines. `save` is called after each change, so a kill loses nothing taken.
pub fn run(rpc: &Rpc, feed: &mut Feed, now: DateTime<Utc>, save: &mut dyn FnMut(&Feed)) -> Result<usize, String> {
    send_feedback(rpc, feed, save)?;
    let mut since = feed.query_since(now);
    let mut added = 0;
    for _ in 0..MAX_PAGES {
        let r = rpc.call("getMasteryNotifications", json!({ "since": since, "limit": PAGE_LIMIT }));
        if !r.ok() {
            return Err(format!("getMasteryNotifications: {}", r.describe()));
        }
        let rows = r.body.get("notifications").and_then(Value::as_array).cloned().unwrap_or_default();
        let (n, newest) = feed.absorb(&rows);
        added += n;
        save(feed);
        // The server returns the OLDEST `limit` after `since`: a full page means more follow,
        // from its newest row's own completedAt.
        match newest {
            Some(t) if rows.len() >= PAGE_LIMIT && t != since => since = t,
            _ => break,
        }
    }
    let b = rpc.call("getBaselineStatus", json!({}));
    if b.ok() {
        feed.baseline = Some(b.body);
        save(feed);
    }
    Ok(added)
}

/// Oldest first. A refused one is dropped; a key or server problem stops the rest.
pub fn send_feedback(rpc: &Rpc, feed: &mut Feed, save: &mut dyn FnMut(&Feed)) -> Result<(), String> {
    while let Some(f) = feed.queue.first().cloned() {
        let r = rpc.call("recordNotificationFeedback", json!({ "runId": f.run_id, "action": f.action }));
        match r.kind {
            Kind::Ok | Kind::Rejected | Kind::TooLarge => {
                feed.queue.remove(0);
                save(feed);
            }
            _ => return Err(format!("recordNotificationFeedback: {}", r.describe())),
        }
    }
    Ok(())
}

/// The baseline line (getBaselineStatus's learning count).
pub fn baseline_line(b: &Value) -> Option<String> {
    let l = b.get("learning")?;
    let (have, need) = (l.get("have")?.as_i64()?, l.get("need")?.as_i64()?);
    Some(if need == 0 {
        "Learning baseline: no concepts yet".into()
    } else if have >= need {
        format!("Learning baseline: set ({have}/{need} concepts)")
    } else {
        let days = l.get("daysLeft").and_then(Value::as_i64).map(|d| format!("~{d} days left")).unwrap_or("estimating your pace".into());
        format!("Learning baseline: {have}/{need} concepts · {days}")
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(id: &str, at: &str, kind: &str, prev: Option<i64>, pct: i64) -> Value {
        json!({"runId": id, "conceptId": "c1", "conceptName": "Ownership", "kind": kind, "percent": pct,
               "previousPercent": prev, "delta": prev.map(|p| pct - p), "confidence": "high",
               "completedAt": at, "quote": " I moved the value "})
    }

    fn feed_at(now: &str) -> Feed {
        let mut f = Feed::default();
        f.query_since(parse_time(now).unwrap());
        f
    }

    #[test]
    fn a_gain_reads_as_the_swift_app_shows_it() {
        let g = Gain::parse(&row("r1", "2026-12-09T10:00:00.000Z", "gain", Some(50), 65)).unwrap();
        assert_eq!(g.line(), "▲ 50% → 65%");
        assert_eq!(g.quote.as_deref(), Some("I moved the value"));
        assert!(Gain::parse(&row("r2", "2026-12-09T10:00:00Z", "gain", Some(70), 65)).is_none(), "a drop is never shown");
        assert_eq!(Gain::parse(&row("r3", "2026-12-09T10:00:00Z", "first_clear", None, 40)).unwrap().line(), "First confident reading: 40%");
    }

    #[test]
    fn the_cursor_moves_and_nothing_taken_comes_back() {
        let mut f = feed_at("2026-12-09T10:00:00Z");
        let page = vec![row("r1", "2026-12-09T09:59:00.000Z", "gain", Some(50), 65)];
        assert_eq!(f.absorb(&page).0, 1);
        assert_eq!(f.since.as_deref(), Some("2026-12-09T09:59:00.000Z"));
        assert_eq!(f.absorb(&page).0, 0, "the overlap re-reads it; seen ids drop it");
        assert_eq!(f.shown.len(), 1);
        // The reach-back of the next query starts before the cursor.
        assert_eq!(f.query_since(parse_time("2026-12-09T11:00:00Z").unwrap()), "2026-12-09T09:44:00.000Z");
    }

    #[test]
    fn history_from_before_the_install_is_not_replayed() {
        let mut f = feed_at("2026-12-09T10:00:00Z");
        assert_eq!(f.absorb(&[row("old", "2026-12-09T09:00:00Z", "gain", Some(10), 30)]).0, 0);
        assert!(f.shown.is_empty());
    }

    #[test]
    fn opened_is_queued_once_and_survives_a_restart() {
        let dir = tempfile::tempdir().unwrap();
        let store = crate::store::Store::at(dir.path().to_path_buf());
        let mut f = feed_at("2026-12-09T10:00:00Z");
        f.absorb(&[row("r1", "2026-12-09T09:59:00Z", "gain", Some(50), 65)]);
        assert!(f.open("r1"));
        assert!(!f.open("r1"), "a second click records nothing");
        assert!(!f.open("unknown"));
        store.write(FILE, &f).unwrap();
        let back: Feed = store.read(FILE).unwrap();
        assert_eq!(back.queue, vec![Feedback { run_id: "r1".into(), action: Action::Opened }]);
        assert_eq!(serde_json::to_value(Action::Opened).unwrap(), json!("opened"));
    }

    #[test]
    fn baseline_line_counts_concepts() {
        assert_eq!(baseline_line(&json!({"learning": {"have": 3, "need": 10, "pacePerDay": 1, "daysLeft": 7}})).unwrap(),
                   "Learning baseline: 3/10 concepts · ~7 days left");
    }
}
