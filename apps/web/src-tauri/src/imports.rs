//! Official data exports: the `.zip` a person requests from ChatGPT or Claude. While the
//! choice is on, a new one in `~/Downloads` is handed once to `ai-vault import`, which
//! writes it into the export root that `chats.rs` uploads from. No browser, no sign-in.
//!
//! An export is a zip with `conversations.json` at its top; with `users.json` or
//! `projects.json` beside it, it is Claude's. ai-vault does the reading: this file only
//! finds the zip, names the provider (ai-vault 3.5.1 takes it as an argument), and keeps
//! the ledger (`chat-imports.json`), by content hash, so a file is imported once however
//! it is renamed or downloaded again. A file ai-vault refused is not tried again by
//! itself; "Choose an export file" always runs.

use crate::store::Store;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, SystemTime};

const FILE: &str = "chat-imports.json";

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Entry {
    file: String,
    provider: String,
    at: String,
    /// False: ai-vault refused it.
    ok: bool,
}

/// By the zip's SHA-256.
type Ledger = BTreeMap<String, Entry>;
/// The zips already looked at in this run of the app, by size and time: none is hashed twice.
type Seen = HashMap<PathBuf, (u64, Option<SystemTime>)>;

#[derive(Serialize, Deserialize, Default)]
#[serde(default)]
struct Saved {
    on: bool,
    done: Ledger,
}

#[derive(Default)]
struct State {
    store: Option<Store>,
    saved: Saved,
    problem: Option<String>,
    /// True once after an import: the chat archive should look now.
    ready: bool,
}

static STATE: LazyLock<Mutex<State>> = LazyLock::new(Mutex::default);
/// One import at a time: the watcher and a chosen file write the same folder.
static RUNNING: Mutex<()> = Mutex::new(());

/// Where the tools are, in the helper's order (`toolPath`, apps/desktop/menu-bar-app/Core.swift).
fn tool_path() -> String {
    let home = crate::store::home();
    let mut nvm: Vec<PathBuf> = std::fs::read_dir(home.join(".nvm/versions/node")).into_iter().flatten().flatten().map(|e| e.path().join("bin")).collect();
    nvm.sort();
    nvm.reverse();
    let dirs = [home.join(".learner/node/bin"), home.join(".learner/ai-vault/bin")].into_iter().chain(nvm).chain([home.join(".local/bin"), home.join(".bun/bin")]);
    let dirs: Vec<String> = dirs.map(|d| d.to_string_lossy().into_owned()).collect();
    format!("{}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin", dirs.join(":"))
}

/// `chatgpt` or `claude` for a provider's export, None for any other file.
fn provider(zip: &Path) -> Option<&'static str> {
    let archive = zip::ZipArchive::new(std::fs::File::open(zip).ok()?).ok()?;
    let names: Vec<String> = archive.file_names().flatten().map(|n| n.into_owned()).collect();
    let has = |name: &str| names.iter().any(|n| n == name);
    has("conversations.json").then(|| if has("users.json") || has("projects.json") { "claude" } else { "chatgpt" })
}

fn sha256(path: &Path) -> std::io::Result<String> {
    let mut hash = Sha256::new();
    std::io::copy(&mut std::fs::File::open(path)?, &mut hash)?;
    Ok(hash.finalize().iter().map(|b| format!("{b:02x}")).collect())
}

/// What runs ai-vault: `path` is its PATH, `out` the export root.
pub struct Importer {
    pub out: PathBuf,
    pub path: String,
}

impl Importer {
    fn here() -> Importer {
        Importer { out: crate::chats::root(), path: tool_path() }
    }

    /// Imports this zip unless the ledger has it (`again`: even then). Ok(true): imported now.
    fn import(&self, zip: &Path, again: bool, done: &mut Ledger, save: &mut dyn FnMut(&Ledger)) -> Result<bool, String> {
        let name = zip.file_name().unwrap_or_default().to_string_lossy().into_owned();
        let provider = provider(zip).ok_or_else(|| format!("{name} is not a ChatGPT or Claude data export: it is not a zip with conversations.json in it"))?;
        let hash = sha256(zip).map_err(|e| format!("could not read {name}: {e}"))?;
        if !again && done.contains_key(&hash) {
            return Ok(false);
        }
        let cli = self.path.split(':').map(|dir| Path::new(dir).join("ai-vault")).find(|p| p.is_file()).ok_or("ai-vault is not installed. Run setup again with the import switched on")?;
        let ran = Command::new(cli)
            .args(["import", provider])
            .arg(zip)
            .args(["--yes", "--output"])
            .arg(&self.out)
            .env("PATH", &self.path)
            .stdin(Stdio::null())
            .output()
            .map_err(|e| format!("ai-vault did not start: {e}"))?;
        done.insert(hash, Entry { file: name.clone(), provider: provider.into(), at: chrono::Utc::now().to_rfc3339(), ok: ran.status.success() });
        save(done);
        if ran.status.success() {
            Ok(true)
        } else {
            let said = String::from_utf8_lossy(&ran.stderr);
            Err(format!("ai-vault could not import {name}: {}", said.lines().rev().find(|l| !l.trim().is_empty()).unwrap_or("no reason given").trim()))
        }
    }

    /// Every export zip in `downloads` that is new. Returns how many were imported; the first problem ends the sweep.
    fn sweep(&self, downloads: &Path, seen: &mut Seen, done: &mut Ledger, save: &mut dyn FnMut(&Ledger)) -> Result<usize, String> {
        let mut zips: Vec<PathBuf> = std::fs::read_dir(downloads).into_iter().flatten().flatten().map(|e| e.path()).collect();
        zips.retain(|p| p.extension().is_some_and(|e| e.eq_ignore_ascii_case("zip")));
        zips.sort();
        let mut imported = 0;
        for zip in zips {
            let Ok(meta) = std::fs::metadata(&zip) else { continue };
            let stamp = (meta.len(), meta.modified().ok());
            // A zip that does not open may still be arriving: it is looked at again when it changes.
            if !meta.is_file() || seen.get(&zip) == Some(&stamp) || provider(&zip).is_none() {
                seen.insert(zip, stamp);
                continue;
            }
            imported += usize::from(self.import(&zip, false, done, save)?);
            seen.insert(zip, stamp);
        }
        Ok(imported)
    }
}

fn save(done: &Ledger) {
    let mut s = STATE.lock().unwrap();
    s.saved.done = done.clone();
    if let Some(store) = &s.store {
        let _ = store.write(FILE, &s.saved);
    }
}

fn finish(result: Result<usize, String>) -> Result<(), String> {
    let mut s = STATE.lock().unwrap();
    s.ready |= matches!(result, Ok(n) if n > 0);
    s.problem = result.as_ref().err().cloned();
    result.map(|_| ())
}

/// Looks in `~/Downloads` while the choice is on: every 30 s, as cheap as listing a folder.
pub fn start(store: Store) {
    let period = Duration::from_secs(if std::env::var("LEARNER_TEST_MODE").as_deref() == Ok("1") { 2 } else { 30 });
    {
        let mut s = STATE.lock().unwrap();
        s.saved = store.read(FILE).unwrap_or_default();
        s.store = Some(store);
    }
    if crate::channel::is_candidate() {
        return;
    }
    std::thread::spawn(move || {
        let mut seen = Seen::new();
        loop {
            if on() {
                let _running = RUNNING.lock().unwrap();
                let mut done = STATE.lock().unwrap().saved.done.clone();
                let _ = finish(Importer::here().sweep(&crate::store::home().join("Downloads"), &mut seen, &mut done, &mut save));
            }
            std::thread::sleep(period);
        }
    });
}

pub fn on() -> bool {
    STATE.lock().unwrap().saved.on
}

pub fn set(on: bool) -> Result<(), String> {
    let mut s = STATE.lock().unwrap();
    s.saved.on = on;
    s.problem = None;
    let store = s.store.as_ref().ok_or("the app has not started")?;
    store.write(FILE, &s.saved).map_err(|e| format!("could not save the choice: {e}"))
}

/// True once after an import.
pub fn take_ready() -> bool {
    std::mem::take(&mut STATE.lock().unwrap().ready)
}

#[tauri::command]
pub fn chat_imports_status() -> Value {
    let s = STATE.lock().unwrap();
    let last = s.saved.done.values().filter(|e| e.ok).max_by(|a, b| a.at.cmp(&b.at));
    json!({ "on": s.saved.on, "imported": s.saved.done.values().filter(|e| e.ok).count(), "last": last, "problem": s.problem })
}

#[tauri::command]
pub fn chat_imports_set(on: bool) -> Result<(), String> {
    if on && crate::channel::is_candidate() {
        return Err(crate::channel::TEST_DATA_ONLY.into());
    }
    set(on)
}

/// "Choose an export file": this zip now, also when it was imported before. Off the main thread: ai-vault runs.
#[tauri::command(async)]
pub fn chat_imports_file(path: String) -> Result<(), String> {
    if crate::channel::is_candidate() {
        return Err(crate::channel::TEST_DATA_ONLY.into());
    }
    let _running = RUNNING.lock().unwrap();
    let mut done = STATE.lock().unwrap().saved.done.clone();
    finish(Importer::here().import(Path::new(&path), true, &mut done, &mut save).map(usize::from))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use std::os::unix::fs::PermissionsExt;

    fn zip(path: &Path, files: &[&str]) {
        let mut z = zip::ZipWriter::new(std::fs::File::create(path).unwrap());
        for name in files {
            z.start_file(*name, zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored)).unwrap();
            z.write_all(b"[]").unwrap();
        }
        z.finish().unwrap();
    }

    #[test]
    fn a_new_export_zip_is_imported_once() {
        let dir = tempfile::tempdir().unwrap();
        let (downloads, bin, out, calls) = (dir.path().join("Downloads"), dir.path().join("bin"), dir.path().join("out"), dir.path().join("calls"));
        std::fs::create_dir_all(&downloads).unwrap();
        std::fs::create_dir_all(&bin).unwrap();
        // A stand-in for ai-vault: it notes how it was called and writes one conversation where the real one would.
        let script = format!("#!/bin/sh\necho \"$@\" >> '{}'\nmkdir -p \"$6/$2/conversations/c1\" && echo '# made up' > \"$6/$2/conversations/c1/conversation.md\"\n", calls.display());
        std::fs::write(bin.join("ai-vault"), script).unwrap();
        std::fs::set_permissions(bin.join("ai-vault"), std::fs::Permissions::from_mode(0o755)).unwrap();
        zip(&downloads.join("chatgpt-export.zip"), &["conversations.json", "user.json", "chat.html"]);
        zip(&downloads.join("holiday-photos.zip"), &["beach.txt"]);
        std::fs::write(downloads.join("half-downloaded.zip"), b"PK").unwrap();

        let importer = Importer { out: out.clone(), path: format!("{}:/usr/bin:/bin", bin.display()) };
        let (mut seen, mut done, mut saves) = (Seen::new(), Ledger::new(), 0);
        let mut sweep = |seen: &mut Seen, done: &mut Ledger| importer.sweep(&downloads, seen, done, &mut |_| saves += 1).unwrap();
        assert_eq!(sweep(&mut seen, &mut done), 1);
        assert_eq!(std::fs::read_to_string(&calls).unwrap(), format!("import chatgpt {} --yes --output {}\n", downloads.join("chatgpt-export.zip").display(), out.display()));
        assert_eq!(crate::chats::files(&out), vec![PathBuf::from("chatgpt/conversations/c1/conversation.md")], "where the uploader looks");

        // The next look, the app started again, and the same export downloaded a second time: nothing runs.
        assert_eq!(sweep(&mut seen, &mut done), 0);
        std::fs::copy(downloads.join("chatgpt-export.zip"), downloads.join("chatgpt-export (1).zip")).unwrap();
        assert_eq!(sweep(&mut Seen::new(), &mut done), 0);
        // Claude's export is told from ChatGPT's by the files beside conversations.json.
        zip(&downloads.join("data-claude.zip"), &["conversations.json", "projects.json", "users.json"]);
        assert_eq!(sweep(&mut seen, &mut done), 1);
        assert_eq!(std::fs::read_to_string(&calls).unwrap().lines().count(), 2);
        assert!(std::fs::read_to_string(&calls).unwrap().lines().last().unwrap().starts_with("import claude "));
        drop(sweep);
        assert_eq!((done.len(), saves), (2, 2), "one ledger entry per export, saved as it is made");
    }
}
