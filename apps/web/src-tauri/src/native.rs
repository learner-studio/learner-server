//! The macOS helper (`apps/desktop`, LearnerNative.app): talk-time coaching, the wristband,
//! Voice ID, screenpipe and the chat export. This file starts, supervises and stops it, sends
//! its trial rows with the app's own key, and holds the state the tray and the window show.
//! The protocol is in `apps/desktop/README.md` ("The helper protocol").
//!
//! Only macOS has a helper; elsewhere everything here answers "nothing". `LEARNER_NATIVE_BIN`
//! names another binary, on any platform (the tests use a stand-in).

use crate::pairing::{self, Pin};
use crate::rpc::{normalized, Kind, Reply, Rpc};
use crate::screenpipe;
use crate::store::Store;
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, LazyLock, Mutex, MutexGuard};
use std::thread::{sleep, spawn};
use std::time::{Duration, Instant};

/// Which features the person switched on. None until then: each one asks macOS for something.
const FILE: &str = "native.json";
const FEATURES: [&str; 3] = ["coach", "capture", "chats"];
const TICK: Duration = Duration::from_millis(100);
/// It waits up to 20 s for a previous helper to leave before it says `ready`.
const READY_WITHIN: Duration = Duration::from_secs(45);
/// Its own shutdown is bounded to about 11 s.
const QUIT_WITHIN: Duration = Duration::from_secs(12);

static NATIVE: LazyLock<Arc<Native>> = LazyLock::new(Arc::default);

/// recordHabitEvents with these events; Err when there is no server or key to send with.
type Call = Arc<dyn Fn(&[Value]) -> Result<Reply, String> + Send + Sync>;

#[derive(Default)]
struct Native(Mutex<Shared>);

#[derive(Default)]
struct Shared {
    store: Option<Store>,
    features: Vec<String>,
    /// Open while the helper runs; closing it ends the helper.
    stdin: Option<ChildStdin>,
    ready: bool,
    /// Its last `state`; null when it is not running.
    state: Value,
    /// Why it is not running, though it should be.
    problem: Option<String>,
    trials_problem: Option<String>,
    /// Its last answer to a command: a refusal, or how a test stimulus went.
    message: Option<String>,
    chats_ready: bool,
}

// What the rest of the app calls.

pub fn start(store: Store) {
    if !supported() {
        return;
    }
    {
        let mut s = NATIVE.lock();
        s.features = store.read(FILE).unwrap_or_default();
        s.store = Some(store.clone());
    }
    let call: Call = Arc::new(move |events| {
        let pin: Pin = store.read(pairing::PIN).ok_or("not paired")?;
        let rpc = Rpc { base: normalized(&pin.api_url), key: pairing::secret_get(&pin.client_id)?, client_id: pin.client_id };
        Ok(rpc.call("recordHabitEvents", json!({ "clientId": rpc.client_id, "events": events })))
    });
    spawn(move || NATIVE.supervise(&binary, call));
}

/// For the tray, or None when all is well.
pub fn problem() -> Option<String> {
    NATIVE.problem()
}

/// What the helper found (`state.screenpipe`); None while it is off or has not looked yet.
pub fn screenpipe() -> Option<String> {
    NATIVE.lock().state["screenpipe"].as_str().map(String::from)
}

/// True once after an export: the chat archive should look now.
pub fn take_chats_ready() -> bool {
    std::mem::take(&mut NATIVE.lock().chats_ready)
}

/// This install carries the helper (not every build does).
pub fn available() -> bool {
    supported() && binary().is_some()
}

pub fn has(feature: &str) -> bool {
    NATIVE.lock().features.iter().any(|f| f == feature)
}

/// Setup's choices, on or off; the other features stay as they are.
pub fn choose(choices: &[(&str, bool)]) -> Result<(), String> {
    let mut features = NATIVE.lock().features.clone();
    features.retain(|f| !choices.iter().any(|(name, _)| f == name));
    features.extend(choices.iter().filter(|(_, on)| *on).map(|(name, _)| name.to_string()));
    NATIVE.command(json!({ "cmd": "features", "value": features }))
}

/// Adds what only the helper knows to a recordAppHeartbeat input.
pub fn add_to_heartbeat(input: &mut Value) {
    NATIVE.add_to_heartbeat(input);
}

#[tauri::command]
pub fn native_status() -> Value {
    NATIVE.status()
}

/// `{"cmd":"features","value":[...]}` chooses the features; any other command goes to the helper.
#[tauri::command]
pub fn native_command(command: Value) -> Result<(), String> {
    NATIVE.command(command)
}

fn supported() -> bool {
    // The helper listens and reads the screen and the chats: never for the release candidate.
    !crate::channel::is_candidate() && (cfg!(target_os = "macos") || std::env::var_os("LEARNER_NATIVE_BIN").is_some())
}

fn binary() -> Option<PathBuf> {
    let path = match std::env::var_os("LEARNER_NATIVE_BIN") {
        Some(p) => PathBuf::from(p),
        None => std::env::current_exe().ok()?.parent()?.join("../Helpers/LearnerNative.app/Contents/MacOS/learner-native"),
    };
    path.is_file().then_some(path)
}

impl Native {
    fn lock(&self) -> MutexGuard<'_, Shared> {
        self.0.lock().unwrap()
    }

    /// Never returns: runs the helper while a feature is on, again after a crash (2 s doubling
    /// to 5 min), and with the new choice when it changes.
    fn supervise(self: &Arc<Self>, binary: &dyn Fn() -> Option<PathBuf>, call: Call) {
        let mut fails = 0u32;
        loop {
            let features = self.lock().features.clone();
            if features.is_empty() {
                fails = 0;
                self.lock().problem = None;
                sleep(TICK);
                continue;
            }
            let began = Instant::now();
            let ended = match binary() {
                Some(path) => self.run(&path, &features, &call),
                None => Err("the macOS helper is missing from this install".into()),
            };
            {
                let mut s = self.lock();
                s.stdin = None;
                s.ready = false;
                s.state = Value::Null;
                s.trials_problem = None;
                s.problem = ended.as_ref().err().cloned();
            }
            let Err(why) = ended else { continue };
            eprintln!("native: {why}");
            fails = if began.elapsed() > Duration::from_secs(600) { 1 } else { fails + 1 };
            let retry = Instant::now() + Duration::from_secs((1u64 << fails.min(9)).min(300));
            while Instant::now() < retry && self.lock().features == features {
                sleep(TICK);
            }
        }
    }

    /// One life of the helper. Ok when it was stopped because the choice of features changed.
    fn run(self: &Arc<Self>, path: &Path, features: &[String], call: &Call) -> Result<(), String> {
        let mut child = Command::new(path)
            .arg("helper")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .map_err(|e| format!("could not start the macOS helper: {e}"))?;
        self.lock().stdin = child.stdin.take();
        let alive = Arc::new(AtomicBool::new(true));
        let (batches, inbox) = mpsc::channel::<Vec<Value>>();
        // Ends with the helper's stdout, and the sender below with it.
        let (me, out, wanted) = (self.clone(), child.stdout.take().unwrap(), features.to_vec());
        spawn(move || {
            for line in BufReader::new(out).lines().map_while(Result::ok) {
                me.event(&line, &wanted, &batches);
            }
        });
        let (me, call, running) = (self.clone(), call.clone(), alive.clone());
        spawn(move || {
            for batch in inbox {
                me.send_trials(&batch, &call, &running);
            }
        });
        let began = Instant::now();
        let ended = loop {
            if let Ok(Some(status)) = child.try_wait() {
                break Err(format!("the macOS helper stopped ({status})"));
            }
            let s = self.lock();
            if s.features != features {
                drop(s);
                self.stop(&mut child);
                break Ok(());
            }
            if !s.ready && began.elapsed() > READY_WITHIN {
                drop(s);
                break Err("the macOS helper does not answer".into());
            }
            drop(s);
            sleep(TICK);
        };
        alive.store(false, Ordering::Relaxed);
        let _ = child.kill();
        let _ = child.wait();
        ended
    }

    /// Asks it to quit and closes its stdin, which means the same.
    fn stop(&self, child: &mut Child) {
        let _ = self.write(&json!({ "cmd": "quit" }));
        self.lock().stdin = None;
        let deadline = Instant::now() + QUIT_WITHIN;
        while Instant::now() < deadline && matches!(child.try_wait(), Ok(None)) {
            sleep(TICK);
        }
    }

    fn write(&self, command: &Value) -> Result<(), String> {
        let mut s = self.lock();
        let pipe = s.stdin.as_mut().ok_or("the macOS helper is not running")?;
        pipe.write_all(format!("{command}\n").as_bytes()).map_err(|e| format!("the macOS helper is gone: {e}"))
    }

    fn event(&self, line: &str, features: &[String], batches: &mpsc::Sender<Vec<Value>>) {
        let Ok(mut e) = serde_json::from_str::<Value>(line) else { return eprintln!("native: not a protocol line") };
        let text = |k: &str| e.get(k).and_then(Value::as_str).unwrap_or_default().to_string();
        match text("event").as_str() {
            "ready" => {
                {
                    let mut s = self.lock();
                    s.ready = true;
                    s.problem = None;
                }
                let _ = self.write(&json!({ "cmd": "start", "features": features }));
            }
            "state" => self.lock().state = e["state"].take(),
            "trials" => {
                if let Value::Array(events) = e["events"].take() {
                    let _ = batches.send(events);
                }
            }
            "chats" => self.lock().chats_ready = true,
            "test_fired" => self.lock().message = Some(text("detail")),
            "error" => {
                eprintln!("native: the helper refused {}: {}", text("cmd"), text("message"));
                self.lock().message = Some(text("message"));
            }
            _ => {}
        }
    }

    /// Sends one batch until the server has decided on every row, then tells the helper.
    fn send_trials(&self, batch: &[Value], call: &Call, alive: &AtomicBool) {
        let mut wait = Duration::from_secs(2);
        let mut done = Verdict::default();
        while alive.load(Ordering::Relaxed) {
            match deliver(batch, call, &mut done) {
                Ok(()) => {
                    self.lock().trials_problem = None;
                    let _ = self.write(&json!({ "cmd": "trials_result", "sent": done.sent, "parked": done.parked }));
                    return;
                }
                Err(why) => self.lock().trials_problem = Some(format!("coaching trials are not reaching learner-server: {why}")),
            }
            let next = Instant::now() + wait;
            while Instant::now() < next && alive.load(Ordering::Relaxed) {
                sleep(TICK);
            }
            wait = (wait * 2).min(Duration::from_secs(300));
        }
    }

    fn command(&self, command: Value) -> Result<(), String> {
        match command.get("cmd").and_then(Value::as_str) {
            Some("features") => {
                let chosen: Vec<String> = serde_json::from_value(command["value"].clone()).map_err(|_| "features takes a list of names")?;
                if let Some(odd) = chosen.iter().find(|f| !FEATURES.contains(&f.as_str())) {
                    return Err(format!("unknown feature {odd}"));
                }
                let mut s = self.lock();
                let store = s.store.as_ref().ok_or("this machine has no macOS helper")?;
                store.write(FILE, &chosen).map_err(|e| format!("could not save the choice: {e}"))?;
                s.features = chosen;
                Ok(())
            }
            // This file's own business.
            None | Some("start" | "quit" | "trials_result") => Err("not a command for the helper".into()),
            Some(_) => {
                self.lock().message = None;
                self.write(&command)
            }
        }
    }

    fn status(&self) -> Value {
        let problem = self.problem();
        let s = self.lock();
        json!({
            "supported": s.store.is_some(), "features": s.features, "running": s.ready,
            "problem": problem, "message": s.message, "state": s.state,
            "screenpipe": screenpipe::warning(s.state["screenpipe"].as_str()),
        })
    }

    fn problem(&self) -> Option<String> {
        let s = self.lock();
        let text = |p: &str| s.state.pointer(p).and_then(Value::as_str);
        let stopped = (text("/capture/state") == Some("stopped")).then(|| format!("screenpipe stopped: {}", text("/capture/detail").unwrap_or("no detail")));
        let first = || {
            let p = s.state["problems"].as_array()?.iter().find(|p| p["waiting"] != Value::Bool(true))?;
            Some(format!("{}: {}", p["source"].as_str()?, p["text"].as_str()?))
        };
        let warning = screenpipe::warning(text("/screenpipe")).map(|w| w.text.to_string());
        s.problem.clone().or(warning).or(stopped).or_else(|| text("/coach/problem").map(|p| format!("coaching: {p}"))).or_else(first).or(s.trials_problem.clone())
    }

    fn add_to_heartbeat(&self, input: &mut Value) {
        let s = self.lock();
        if s.state.is_null() {
            return;
        }
        let capture = &s.state["capture"];
        input["captureState"] = match capture["state"].as_str() {
            Some("recording") => "recording",
            Some("degraded") => "paused",
            _ => "stopped",
        }
        .into();
        input["screenpipeVersion"] = capture["version"].clone();
        input["lastVaultExportAt"] = s.state["chats"]["lastRun"].clone();
        let queued = input["outboxDepth"].as_u64().unwrap_or(0) + s.state["trials"]["unsent"].as_u64().unwrap_or(0);
        input["outboxDepth"] = queued.into();
        input["detail"]["capture"] = capture["detail"].clone();
        input["detail"]["capturePhase"] = capture["phase"].clone();
        input["detail"]["problems"] = s.state["problems"].clone();
    }
}

#[derive(Default, Debug, PartialEq)]
struct Verdict {
    sent: Vec<String>,
    parked: Vec<String>,
}

/// A refused batch is halved until the refused row is alone, and that one is parked. Err: try
/// again later; `done` keeps what was decided, and those rows are not sent again.
fn deliver(batch: &[Value], call: &Call, done: &mut Verdict) -> Result<(), String> {
    let id = |e: &Value| e["eventId"].as_str().unwrap_or_default().to_string();
    let left: Vec<Value> = batch.iter().filter(|e| !done.sent.contains(&id(e)) && !done.parked.contains(&id(e))).cloned().collect();
    if left.is_empty() {
        return Ok(());
    }
    let r = call(&left)?;
    match r.kind {
        Kind::Ok => done.sent.extend(left.iter().map(id)),
        Kind::Rejected | Kind::TooLarge if left.len() == 1 => {
            eprintln!("native: learner-server refused trial {}: {}", id(&left[0]), r.describe());
            done.parked.push(id(&left[0]));
        }
        Kind::Rejected | Kind::TooLarge => {
            let (a, b) = left.split_at(left.len() / 2);
            deliver(a, call, done)?;
            deliver(b, call, done)?;
        }
        Kind::Auth | Kind::Transient | Kind::Unexpected => return Err(r.describe()),
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    fn reply(status: u16) -> Result<Reply, String> {
        Ok(Reply { status, kind: crate::rpc::classify(status), body: Value::Null })
    }

    fn rows(ids: &[&str]) -> Vec<Value> {
        ids.iter().map(|i| json!({ "eventId": i })).collect()
    }

    fn until(what: &str, f: impl Fn() -> bool) {
        let deadline = Instant::now() + Duration::from_secs(20);
        while !f() {
            assert!(Instant::now() < deadline, "never happened: {what}");
            sleep(Duration::from_millis(20));
        }
    }

    /// A helper made of sh, supervised with coaching on.
    fn helper(dir: &tempfile::TempDir, script: &str, call: Call) -> Arc<Native> {
        let bin = dir.path().join("helper");
        std::fs::write(&bin, format!("#!/bin/sh\ncd '{}'\n{script}\n", dir.path().display())).unwrap();
        std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        let native = Arc::new(Native::default());
        {
            let mut s = native.lock();
            s.store = Some(Store::at(dir.path().join("config")));
            s.features = vec!["coach".into()];
        }
        let me = native.clone();
        spawn(move || me.supervise(&|| Some(bin.clone()), call));
        native
    }

    #[test]
    fn one_life_start_state_trials_and_a_clean_stop() {
        let dir = tempfile::tempdir().unwrap();
        let native = helper(
            &dir,
            r#"echo "$1" > arg
echo '{"event":"ready","protocol":1}'
read -r start; echo "$start" > start
echo '{"event":"state","state":{"capture":{"state":"stopped","detail":"port 3030 closed"},"trials":{"unsent":2}}}'
echo '{"event":"chats","summary":"ok"}'
echo '{"event":"trials","events":[{"eventId":"a"},{"eventId":"b"}]}'
read -r result; echo "$result" > result
while read -r line; do echo "$line" >> rest; done
echo ended > ended"#,
            Arc::new(|_| reply(200)),
        );
        let read = |name: &str| std::fs::read_to_string(dir.path().join(name)).unwrap_or_default();
        until("the trials are answered", || read("result").ends_with('\n'));
        assert_eq!(read("arg"), "helper\n");
        assert_eq!(serde_json::from_str::<Value>(&read("start")).unwrap(), json!({"cmd": "start", "features": ["coach"]}));
        assert_eq!(serde_json::from_str::<Value>(&read("result")).unwrap(), json!({"cmd": "trials_result", "sent": ["a", "b"], "parked": []}));
        assert_eq!(native.problem().as_deref(), Some("screenpipe stopped: port 3030 closed"));
        assert!(native.lock().chats_ready);
        native.lock().state["screenpipe"] = json!("not_installed");
        assert!(native.problem().unwrap().contains("not installed"));
        assert_eq!(native.status()["screenpipe"]["button"], "Install screenpipe");

        native.command(json!({"cmd": "set", "key": "wristband", "value": true})).unwrap();
        assert!(native.command(json!({"cmd": "quit"})).is_err());
        assert!(native.command(json!({"cmd": "features", "value": ["camera"]})).is_err());
        native.command(json!({"cmd": "features", "value": []})).unwrap();
        until("it stops", || read("ended") == "ended\n");
        assert_eq!(read("rest").lines().map(|l| serde_json::from_str::<Value>(l).unwrap()["cmd"].clone()).collect::<Vec<_>>(), ["set", "quit"]);
        until("nothing is wrong once it is off", || native.problem().is_none() && !native.lock().ready);
        assert_eq!(Store::at(dir.path().join("config")).read::<Vec<String>>(FILE), Some(vec![]));
    }

    /// The real helper, in `LEARNER_NATIVE_BIN`; run by hand on a Mac.
    #[test]
    #[ignore = "needs the real helper, on macOS"]
    fn the_real_helper_starts_reports_its_state_and_stops() {
        let dir = tempfile::tempdir().unwrap();
        let native = Arc::new(Native::default());
        {
            let mut s = native.lock();
            s.store = Some(Store::at(dir.path().join("config")));
            s.features = vec!["capture".into()];
        }
        let me = native.clone();
        spawn(move || me.supervise(&binary, Arc::new(|_| reply(200))));
        until("its state shows", || native.status()["state"]["capture"]["state"] == "stopped");
        assert!(native.problem().unwrap().contains("need screenpipe"));
        let mut beat = json!({"detail": {}});
        native.add_to_heartbeat(&mut beat);
        assert!(beat["detail"]["capture"].is_string(), "{beat}");
        native.command(json!({"cmd": "features", "value": []})).unwrap();
        until("it stops", || !native.lock().ready && native.problem().is_none());
    }

    #[test]
    fn a_crash_is_said_and_it_runs_again() {
        let dir = tempfile::tempdir().unwrap();
        let native = helper(&dir, "[ -e once ] || { touch once; exit 7; }\necho '{\"event\":\"ready\"}'\ncat > /dev/null", Arc::new(|_| reply(200)));
        until("the crash shows", || native.problem().is_some_and(|p| p.contains("stopped (exit status: 7)")));
        until("it is back", || native.lock().ready && native.problem().is_none());
        native.command(json!({"cmd": "features", "value": []})).unwrap();
    }

    #[test]
    fn a_refused_row_is_parked_alone_and_an_outage_resends_only_the_rest() {
        let refusing: Call = Arc::new(|e| reply(if e.iter().any(|e| e["eventId"] == "bad") { 422 } else { 200 }));
        let mut done = Verdict::default();
        deliver(&rows(&["a", "b", "bad", "c"]), &refusing, &mut done).unwrap();
        assert_eq!(done, Verdict { sent: vec!["a".into(), "b".into(), "c".into()], parked: vec!["bad".into()] });

        // The first half is taken, then the server goes away.
        let flaky: Call = Arc::new(|e| reply(if e.len() == 4 { 413 } else if e[0]["eventId"] == "a" { 200 } else { 503 }));
        let mut done = Verdict::default();
        let batch = rows(&["a", "b", "c", "d"]);
        assert!(deliver(&batch, &flaky, &mut done).unwrap_err().contains("503"));
        assert_eq!(done.sent, ["a", "b"]);
        let back: Call = Arc::new(|e| {
            assert_eq!(e.len(), 2);
            reply(200)
        });
        deliver(&batch, &back, &mut done).unwrap();
        assert_eq!(done.sent, ["a", "b", "c", "d"]);
    }

    #[test]
    fn the_heartbeat_carries_the_helpers_state() {
        let native = Native::default();
        let mut beat = json!({"captureState": "stopped", "outboxDepth": 1, "detail": {"platform": "macos"}});
        let before = beat.clone();
        native.add_to_heartbeat(&mut beat);
        assert_eq!(beat, before);
        native.lock().state = json!({"capture": {"state": "degraded", "detail": "paused", "version": "0.3.0"}, "trials": {"unsent": 2}, "problems": []});
        native.add_to_heartbeat(&mut beat);
        assert_eq!((beat["captureState"].as_str(), beat["outboxDepth"].as_u64(), beat["screenpipeVersion"].as_str()), (Some("paused"), Some(3), Some("0.3.0")));
        assert_eq!(beat["lastVaultExportAt"], Value::Null);
    }
}
