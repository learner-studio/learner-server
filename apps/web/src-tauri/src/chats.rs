//! Chat archive (the Swift app's Archive.swift): every changed ai-vault `conversation.md`
//! under `$AI_VAULT_DATA` (default `~/ai-vault-data`) goes to archiveConversationDocuments,
//! at most 50 per call, always the whole conversation (the server dedupes on documentId).
//! A ledger (`chats-ledger.json`) resends a file only when its content hash changes; it is
//! written only after the server acknowledged, so a kill mid-upload resends that batch and
//! the server counts it `unchanged`. 400/422 parks one document; 413 halves the batch.
//!
//! Export layout: `<root>/<provider>/conversations/<id>/conversation.md`:
//! `# title`, `**Provider:**`, `**Created:**` header lines, then `---`-separated
//! `## User` / `## Assistant` sections (a role heading counts only after a separator),
//! each optionally opening with a `*<timestamp>*` line, and a `## Metadata` section.

use crate::rpc::{Kind, Rpc};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

pub const LEDGER: &str = "chats-ledger.json";
const BATCH: usize = 50;
const MAX_MESSAGE_CHARS: usize = 500_000;
const MAX_MESSAGES: usize = 5_000;

/// Per file: the hash last sent (or parked) and how it ended.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Entry {
    pub hash: String,
    /// "synced" or "failed" (refused by the server or unreadable: parked until the file changes).
    pub status: String,
}

pub type Ledger = BTreeMap<String, Entry>;

static SEPARATOR: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\s*(---|\*\*\*|___)\s*$").unwrap());
static HEADING: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^##\s+(.+?)\s*$").unwrap());
static STAMP: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[*_](\d{4}-\d{2}-\d{2}T[^*_\s]+)[*_]$").unwrap());
static ATTACHMENTS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\*\*Attachments:\*\*\s*$").unwrap());
static LIST_ITEM: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\s*[-*]\s+").unwrap());

pub fn root() -> PathBuf {
    std::env::var_os("AI_VAULT_DATA").map(PathBuf::from).unwrap_or_else(|| crate::store::home().join("ai-vault-data"))
}

fn sha256(bytes: &[u8]) -> String {
    Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect()
}

fn role(heading: &str) -> Option<&'static str> {
    match heading.to_lowercase().as_str() {
        "user" | "human" | "you" => Some("user"),
        "assistant" | "chatgpt" | "claude" | "gemini" | "model" => Some("assistant"),
        "metadata" => Some("metadata"),
        _ => None,
    }
}

fn source(provider: &str) -> Option<&'static str> {
    match provider.trim().to_lowercase().as_str() {
        "chatgpt" | "openai" => Some("chatgpt"),
        "claude" | "claude-ai" | "claude.ai" | "anthropic" => Some("claude-ai"),
        "gemini" | "bard" => Some("gemini"),
        _ => None,
    }
}

/// ISO-8601 with an offset (what the contract takes), else None.
fn instant(raw: &str) -> Option<String> {
    let v = raw.trim();
    chrono::DateTime::parse_from_rfc3339(v).ok().map(|_| v.to_string())
}

fn header(head: &[&str], name: &str) -> Option<String> {
    let prefix = format!("**{}:**", name.to_lowercase());
    head.iter().find_map(|l| {
        let lower = l.to_lowercase();
        lower.starts_with(&prefix).then(|| l[prefix.len()..].trim().to_string()).filter(|v| !v.is_empty())
    })
}

fn follows_separator(lines: &[&str], i: usize) -> bool {
    (i >= 1 && SEPARATOR.is_match(lines[i - 1])) || (i >= 2 && lines[i - 1].trim().is_empty() && SEPARATOR.is_match(lines[i - 2]))
}

/// One file's DesktopConversationDocument, or why it has none. `path` is
/// `<provider>/conversations/<id>/conversation.md` relative to the export root.
pub fn parse(rel: &Path, content: &str) -> Result<Value, String> {
    let parts: Vec<String> = rel.iter().map(|s| s.to_string_lossy().into_owned()).collect();
    let conversation_id = parts.get(parts.len().wrapping_sub(2)).cloned().unwrap_or_else(|| "unnamed".into());
    let content = content.replace("\r\n", "\n").replace('\r', "\n");
    let lines: Vec<&str> = content.split('\n').collect();
    let sections: Vec<(usize, &str)> = (0..lines.len())
        .filter(|&i| follows_separator(&lines, i))
        .filter_map(|i| HEADING.captures(lines[i]).and_then(|c| role(&c[1])).map(|r| (i, r)))
        .collect();
    let head = &lines[..sections.first().map_or(lines.len(), |s| s.0)];
    let provider = parts.first().and_then(|p| source(p)).or_else(|| header(head, "Provider").and_then(|p| source(&p)));
    let provider_name = parts.first().cloned().unwrap_or_default();
    let safe: String = conversation_id.chars().map(|c| if c.is_ascii_alphanumeric() || "._:-".contains(c) { c } else { '_' }).collect();
    let document_id: String = format!("ai-vault:{}:{safe}", provider.unwrap_or("other")).chars().take(300).collect();
    let title = head.iter().find(|l| l.starts_with("# ")).map(|l| l[2..].trim().chars().take(500).collect::<String>());
    let created = header(head, "Created").and_then(|v| instant(&v));

    let mut messages = Vec::new();
    for (n, &(start, kind)) in sections.iter().enumerate() {
        if kind == "metadata" {
            continue;
        }
        let end = sections.get(n + 1).map_or(lines.len(), |s| s.0);
        let mut body: Vec<&str> = lines[start + 1..end].to_vec();
        while body.last().is_some_and(|l| l.trim().is_empty() || SEPARATOR.is_match(l)) {
            body.pop();
        }
        let mut at = None;
        if let Some(first) = body.iter().position(|l| !l.trim().is_empty()) {
            if let Some(c) = STAMP.captures(body[first].trim()) {
                at = instant(&c[1]);
                body.drain(..=first);
            }
        }
        let mut kept = Vec::new();
        let mut i = 0;
        while i < body.len() {
            if ATTACHMENTS.is_match(body[i]) {
                i += 1;
                while i < body.len() && LIST_ITEM.is_match(body[i]) {
                    i += 1;
                }
                continue;
            }
            kept.push(body[i]);
            i += 1;
        }
        let text: String = kept.join("\n").trim().chars().take(MAX_MESSAGE_CHARS).collect();
        if text.is_empty() {
            continue;
        }
        let mut m = Map::new();
        m.insert("role".into(), json!(kind));
        m.insert("text".into(), json!(text));
        if let Some(at) = at {
            m.insert("at".into(), json!(at));
        }
        messages.push(Value::Object(m));
    }
    messages.truncate(MAX_MESSAGES);
    let occurred = created.or_else(|| messages.iter().find_map(|m| m.get("at").and_then(Value::as_str).map(str::to_string)));
    let Some(occurred_at) = occurred else { return Err("no-timestamp".into()) };
    if messages.is_empty() {
        return Err("no-messages".into());
    }
    Ok(json!({
        "documentId": document_id,
        "source": provider.unwrap_or("other"),
        "title": title,
        "occurredAt": occurred_at,
        "messages": messages,
        "metadata": { "exporter": "ai-vault", "provider": provider_name, "conversationId": conversation_id,
                      "contentSha256": sha256(content.as_bytes()), "messageCount": messages.len() },
    }))
}

/// Every `conversation.md` exactly three levels under the root, sorted.
pub fn files(root: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let dirs = |p: &Path| std::fs::read_dir(p).into_iter().flatten().flatten().map(|e| e.path()).filter(|p| p.is_dir()).collect::<Vec<_>>();
    for provider in dirs(root) {
        for conv in dirs(&provider.join("conversations")) {
            let f = conv.join("conversation.md");
            if f.is_file() {
                out.push(f.strip_prefix(root).unwrap().to_path_buf());
            }
        }
    }
    out.sort();
    out
}

/// One sweep. Returns how many documents the server took; the ledger is saved after
/// each acknowledged batch.
pub fn sweep(rpc: &Rpc, root: &Path, ledger: &mut Ledger, save: &mut dyn FnMut(&Ledger)) -> Result<usize, String> {
    let mut pending: Vec<(String, String, Value)> = Vec::new();
    for rel in files(root) {
        let key = rel.to_string_lossy().into_owned();
        let Ok(bytes) = std::fs::read(root.join(&rel)) else { continue };
        let hash = sha256(&bytes);
        if ledger.get(&key).is_some_and(|e| e.hash == hash) {
            continue;
        }
        match parse(&rel, &String::from_utf8_lossy(&bytes)) {
            Ok(doc) => pending.push((key, hash, doc)),
            Err(why) => {
                eprintln!("chats: {key} skipped ({why})");
                ledger.insert(key, Entry { hash, status: "failed".into() });
                save(ledger);
            }
        }
    }
    let mut sent = 0;
    let mut limit = BATCH;
    while !pending.is_empty() {
        let n = limit.min(pending.len());
        let docs: Vec<Value> = pending[..n].iter().map(|p| p.2.clone()).collect();
        let r = rpc.call_with("archiveConversationDocuments", json!({ "clientId": rpc.client_id, "documents": docs }), std::time::Duration::from_secs(60));
        let status = match r.kind {
            Kind::Ok => "synced",
            Kind::Rejected | Kind::TooLarge if n > 1 => {
                limit = n / 2;
                continue;
            }
            Kind::Rejected | Kind::TooLarge => "failed",
            _ => return Err(format!("archiveConversationDocuments: {}", r.describe())),
        };
        for (key, hash, _) in pending.drain(..n) {
            ledger.insert(key, Entry { hash, status: status.into() });
        }
        save(ledger);
        if status == "synced" {
            sent += n;
        }
        limit = BATCH;
    }
    Ok(sent)
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE: &str = "# Borrowing\n\n**Provider:** chatgpt\n**Created:** 2024-06-22T12:45:56.025Z\n**Messages:** 2\n\n---\n\n## User\n*2024-06-22T12:45:56.033Z*\n\nWhy does the borrow end here?\n\n**Attachments:**\n- [audio: a](b)\n\n---\n\n## Assistant\n\n## Summary\nBecause the last use is above.\n\n---\n\n## Metadata\n\n```json\n{ \"messageCount\": 2 }\n```\n";

    #[test]
    fn parses_an_ai_vault_conversation() {
        let doc = parse(Path::new("chatgpt/conversations/abc 1/conversation.md"), SAMPLE).unwrap();
        assert_eq!(doc["documentId"], "ai-vault:chatgpt:abc_1");
        assert_eq!(doc["source"], "chatgpt");
        assert_eq!(doc["title"], "Borrowing");
        assert_eq!(doc["occurredAt"], "2024-06-22T12:45:56.025Z");
        let m = doc["messages"].as_array().unwrap();
        assert_eq!(m.len(), 2);
        assert_eq!(m[0], json!({"role": "user", "text": "Why does the borrow end here?", "at": "2024-06-22T12:45:56.033Z"}));
        assert_eq!(m[1]["text"], "## Summary\nBecause the last use is above.", "a heading inside an answer is body text");
    }

    #[test]
    fn a_file_without_messages_or_time_has_no_document() {
        assert_eq!(parse(Path::new("chatgpt/conversations/x/conversation.md"), "# t\n").unwrap_err(), "no-timestamp");
    }

    #[test]
    fn finds_files_in_the_export_layout() {
        let dir = tempfile::tempdir().unwrap();
        let conv = dir.path().join("claude/conversations/c1");
        std::fs::create_dir_all(&conv).unwrap();
        std::fs::write(conv.join("conversation.md"), SAMPLE).unwrap();
        std::fs::write(dir.path().join("claude/stray.md"), "x").unwrap();
        assert_eq!(files(dir.path()), vec![PathBuf::from("claude/conversations/c1/conversation.md")]);
    }
}
