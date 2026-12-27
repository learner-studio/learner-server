//! learner-server's own client code, run with bun from a learner-server checkout, as the
//! Swift app does (Sessions.swift, ClaudeHook.swift):
//!
//! - the CLI uploader (`clients/uploader`, `--watch`) when the server says
//!   `uploader.required` (remote topology): it tails ~/.claude/projects and ~/.codex/sessions
//!   into uploadTranscript, durable on its own (offset-addressed, state file, server as the
//!   source of truth). The key goes in its environment, never on disk. It dies with the app
//!   (PR_SET_PDEATHSIG), and its lock is taken over from a dead one, so a kill never leaves
//!   two running.
//! - the Claude Code hook installer (`clients/hook/src/install.ts`), pointed at the paired
//!   server and at `learner-desktop key <clientId>` for the key (never the key itself),
//!   then its `--check`.

use crate::pairing::Pin;
use serde_json::Value;
use std::os::unix::process::CommandExt;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

pub fn repo() -> PathBuf {
    std::env::var_os("LEARNER_SERVER_REPO").map(PathBuf::from).unwrap_or_else(|| crate::store::home().join("code/learner-server"))
}

pub fn bun() -> PathBuf {
    std::env::var_os("LEARNER_BUN").map(PathBuf::from).unwrap_or_else(|| crate::store::home().join(".bun/bin/bun"))
}

/// The child is killed when this process dies, however it dies.
pub fn die_with_parent(cmd: &mut Command) -> &mut Command {
    // SAFETY: prctl is async-signal-safe and touches no Rust state.
    unsafe {
        cmd.pre_exec(|| {
            libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGTERM);
            Ok(())
        })
    }
}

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
        let entry = repo().join("clients/uploader/src/index.ts");
        if !entry.is_file() {
            return Some(format!("no learner-server checkout at {} for the transcript uploader", repo().display()));
        }
        let mut cmd = Command::new(bun());
        cmd.arg(&entry)
            .args(["--watch", "--interval", &interval.to_string()])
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
    let installer = repo().join("clients/hook/src/install.ts");
    if !installer.is_file() || !bun().is_file() {
        // As the Swift app: no checkout or no bun is not a fault of this app; nothing to wire.
        return Ok(format!("not installed: no learner-server checkout with the hook installer at {}", repo().display()));
    }
    let me = std::env::current_exe().map_err(|e| e.to_string())?;
    let key_command = serde_json::to_string(&[me.to_string_lossy().as_ref(), "key", &pin.client_id]).unwrap();
    let install = |parts: Option<i64>| {
        let mut cmd = Command::new(bun());
        cmd.arg(&installer).args(which).arg("--bun").arg(bun()).args(["--server-url", &pin.api_url, "--key-command-json", &key_command]);
        if let Some(n) = parts {
            cmd.args(["--catalog-parts", &n.to_string()]);
        }
        run(&mut cmd, Duration::from_secs(60))
    };
    let check = || parse_check(&run(Command::new(bun()).arg(&installer).args(which).arg("--check"), Duration::from_secs(60)).1);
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

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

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
