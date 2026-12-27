//! The two clients that run beside the app, both part of `learner-setup` (wizard::setup_bin):
//!
//! - `learner-setup uploader --watch` when the server says `uploader.required` (remote
//!   topology): it tails ~/.claude/projects and ~/.codex/sessions into uploadTranscript,
//!   durable on its own (offset-addressed, state file, server as the source of truth). The key
//!   goes in its environment, never on disk. It dies with the app (platform.rs), and its lock
//!   is taken over from a dead one, so a kill never leaves two running.
//! - `learner-setup hook-install`, pointed at the paired server and at
//!   `learner-desktop key <clientId>` for the key (never the key itself), then its `--check`.
//!   The release candidate never runs it: those settings are the app's in daily use. It keeps
//!   only `learning-hook-rc.json`, which the hook reads for a chat that chose `rc`.

use crate::pairing::Pin;
use crate::platform::die_with_parent;
use crate::wizard::setup_bin;
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

/// The uploader helper, restarted when it exits.
#[derive(Default)]
pub struct Uploader {
    child: Option<Child>,
    started: Option<Instant>,
}

impl Uploader {
    /// Keeps it running (`want`) or stopped. Returns a problem for the tray, if any.
    pub fn supervise(&mut self, want: bool, pin: &Pin, key: &str, state_dir: &std::path::Path, interval: u64) -> Option<String> {
        if let Some(c) = self.child.as_mut() {
            match c.try_wait() {
                Ok(None) if want => return None,
                Ok(None) => {
                    self.stop();
                    return None;
                }
                Ok(Some(status)) => {
                    self.child = None;
                    if want && status.code() != Some(3) {
                        eprintln!("uploader exited: {status}");
                    }
                }
                Err(_) => self.child = None,
            }
        }
        if !want {
            return None;
        }
        if self.started.is_some_and(|t| t.elapsed() < Duration::from_secs(interval.max(5))) {
            return Some("the transcript uploader keeps exiting".into());
        }
        let bin = match setup_bin() {
            Ok(b) => b,
            Err(e) => return Some(format!("no transcript uploader: {e}")),
        };
        let mut cmd = Command::new(bin);
        cmd.args(["uploader", "--watch", "--interval", &interval.to_string()])
            .env("LEARNER_URL", &pin.api_url)
            .env("LEARNER_CLIENT_ID", &pin.client_id)
            .env("LEARNER_API_KEY", key)
            .env("LEARNER_UPLOAD_STATE_DIR", state_dir)
            .stdin(Stdio::null());
        match die_with_parent(&mut cmd).spawn() {
            Ok(c) => {
                self.child = Some(c);
                self.started = Some(Instant::now());
                None
            }
            Err(e) => Some(format!("could not start the transcript uploader: {e}")),
        }
    }

    pub fn stop(&mut self) {
        if let Some(mut c) = self.child.take() {
            unsafe { libc::kill(c.id() as i32, libc::SIGTERM) };
            let deadline = Instant::now() + Duration::from_secs(5);
            while Instant::now() < deadline && matches!(c.try_wait(), Ok(None)) {
                std::thread::sleep(Duration::from_millis(100));
            }
            let _ = c.kill();
            let _ = c.wait();
        }
    }
}

/// The uploader's status.json problem (learner-server's rules), or None when healthy.
pub fn uploader_problem(status: Option<&Value>) -> Option<String> {
    let s = status?;
    match s.get("state").and_then(Value::as_str) {
        Some("auth-error") => Some("the server refused the device key (transcript uploader)".into()),
        Some("error") => Some(format!("transcript uploader: {}", s.get("lastError").and_then(Value::as_str).unwrap_or("error"))),
        _ => None,
    }
}

/// Runs a program with a deadline; SIGKILL when it is over. (exit ok, stdout).
fn run(cmd: &mut Command, timeout: Duration) -> (bool, String) {
    let child = die_with_parent(cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped())).spawn();
    let Ok(mut child) = child else { return (false, "could not start".into()) };
    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(100)),
            _ => {
                let _ = child.kill();
                break;
            }
        }
    }
    match child.wait_with_output() {
        Ok(o) => (o.status.success(), String::from_utf8_lossy(&o.stdout).into_owned() + &String::from_utf8_lossy(&o.stderr)),
        Err(e) => (false, e.to_string()),
    }
}

/// The installer's `--check` report: the last output line that is a JSON object with `ok`.
pub fn parse_check(output: &str) -> Option<Value> {
    output.lines().rev().find_map(|l| serde_json::from_str::<Value>(l).ok().filter(|v| v.get("ok").is_some_and(Value::is_boolean)))
}

/// What a check means (ClaudeHook.outcome in the Swift app): Ok(summary) or Err(problem).
pub fn check_verdict(c: Option<&Value>, cli: &str) -> Result<String, String> {
    let c = c.ok_or("the hook check printed no report")?;
    let s = |k: &str| c.get(k).and_then(Value::as_str).unwrap_or("missing").to_string();
    if c["ok"] == Value::Bool(true) {
        return Ok(format!("wired into {cli} ({} catalog parts)", c.get("catalogParts").and_then(Value::as_i64).unwrap_or(0)));
    }
    Err(match s("server").as_str() {
        "no credential" => format!("the {cli} hook cannot read the device key"),
        x if x.starts_with("refused") => format!("learner-server refused the device key for the {cli} hook ({x})"),
        "ok" => format!("the hook is not fully wired (config {})", s("config")),
        x => format!("the {cli} hook cannot reach learner-server ({x})"),
    })
}

/// Install, then check (with more catalog parts when the server asks, up to 12).
/// `provider`: `claude`, or `agy` for Antigravity CLI.
pub fn install_hook(pin: &Pin, provider: &str) -> Result<String, String> {
    let cli = if provider == "agy" { "Antigravity CLI" } else { "Claude Code" };
    let which: &[&str] = if provider == "agy" { &["--provider", "agy"] } else { &[] };
    let bin = setup_bin().map_err(|e| format!("the hook is not installed: {e}"))?;
    let me = std::env::current_exe().map_err(|e| e.to_string())?;
    let key_command = serde_json::to_string(&[me.to_string_lossy().as_ref(), "key", &pin.client_id]).unwrap();
    let install = |parts: Option<i64>| {
        let mut cmd = Command::new(&bin);
        cmd.arg("hook-install").args(which).args(["--server-url", &pin.api_url, "--key-command-json", &key_command]);
        if let Some(n) = parts {
            cmd.args(["--catalog-parts", &n.to_string()]);
        }
        run(&mut cmd, Duration::from_secs(60))
    };
    let check = || parse_check(&run(Command::new(&bin).arg("hook-install").args(which).arg("--check"), Duration::from_secs(60)).1);
    let (ok, out) = install(None);
    if !ok {
        return Err(format!("the hook installer failed: {}", out.lines().last().unwrap_or("")));
    }
    let mut report = check();
    if let Some(needed) = report.as_ref().and_then(|c| c.get("catalogPartsNeeded")).and_then(Value::as_i64).filter(|n| (1..=12).contains(n)) {
        if report.as_ref().is_some_and(|c| c["ok"] != Value::Bool(true)) {
            install(Some(needed));
            report = check();
        }
    }
    check_verdict(report.as_ref(), cli)
}

/// Beside the hook's own settings (clients/hook/src/config.ts `rcConfig`).
pub fn candidate_hook_file() -> PathBuf {
    let config = std::env::var_os("LEARNER_HOOK_CONFIG").map(PathBuf::from).unwrap_or_else(|| crate::store::home().join(".claude/learning-hook.json"));
    config.with_file_name("learning-hook-rc.json")
}

/// Where the release candidate is, for the hook: its server and the command that prints its
/// key. Without a pairing the file goes, so a chat on `rc` stops instead of using a dead key.
pub fn candidate_hook(file: &Path, pin: Option<&Pin>) -> Result<String, String> {
    let Some(pin) = pin else {
        let _ = std::fs::remove_file(file);
        return Ok("off (not paired)".into());
    };
    let me = std::env::current_exe().map_err(|e| e.to_string())?;
    let said = serde_json::json!({ "serverUrl": pin.api_url, "keyCommand": [me.to_string_lossy(), "key", pin.client_id] });
    let write = || {
        std::fs::create_dir_all(file.parent().unwrap_or(Path::new("/")))?;
        crate::store::write_atomic(file, &serde_json::to_vec_pretty(&said)?)
    };
    write().map_err(|e| format!("could not write {}: {e}", file.display()))?;
    Ok("for chats that chose rc (bun run hook:target rc --session <id>)".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn the_candidate_writes_its_own_hook_file_and_never_runs_hook_install() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        // The dev app's settings.
        let (settings, file) = (dir.path().join("learning-hook.json"), dir.path().join("learning-hook-rc.json"));
        std::fs::write(&settings, "dev").unwrap();
        let pin = Pin { api_url: "https://rc.example.test".into(), client_id: "laptop-rc".into() };
        candidate_hook(&file, Some(&pin)).unwrap();
        let said: Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
        assert_eq!(said["serverUrl"], "https://rc.example.test");
        assert_eq!(said["keyCommand"], json!([std::env::current_exe().unwrap().to_string_lossy(), "key", "laptop-rc"]));
        assert_eq!(std::fs::metadata(&file).unwrap().permissions().mode() & 0o777, 0o600);
        // Nothing else in the folder: no settings.json, no hook files, and dev's settings as they were.
        assert_eq!(std::fs::read_to_string(&settings).unwrap(), "dev");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 2);
        // Unpaired, the file goes.
        candidate_hook(&file, None).unwrap();
        assert!(!file.exists());
    }

    #[test]
    fn reads_the_installers_check_report() {
        let out = "bun noise\n{\"ok\":true,\"installed\":true,\"server\":\"ok\",\"catalogParts\":5}\n";
        assert_eq!(check_verdict(parse_check(out).as_ref(), "Claude Code").unwrap(), "wired into Claude Code (5 catalog parts)");
        let refused = json!({"ok": false, "server": "refused (401)"});
        assert!(check_verdict(Some(&refused), "Claude Code").unwrap_err().contains("refused"));
        assert!(check_verdict(None, "Claude Code").is_err());
    }

    #[test]
    fn uploader_status_problems() {
        assert!(uploader_problem(Some(&json!({"state": "auth-error"}))).is_some());
        assert!(uploader_problem(Some(&json!({"state": "ok"}))).is_none());
        assert!(uploader_problem(None).is_none());
    }
}
