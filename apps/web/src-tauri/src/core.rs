//! The app's one worker thread: the pairing flow and the recurring jobs (health, heartbeat,
//! mastery feed, chat archive, transcript uploader, Claude Code hook), with backoff, and
//! the one `View` the window and the tray show. Everything that must survive a kill is in
//! the Store before the call that depends on it; everything else is rebuilt at launch.

use crate::feed::{self, Feed};
use crate::pairing::{self, Next, Pin, Progress};
use crate::platform;
use crate::rpc::{self, Kind, Rpc};
use crate::store::Store;
use crate::wizard::Wizard;
use crate::{channel, chats, helpers, imports, native};
use chrono::Utc;
use serde::Serialize;
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

#[derive(Serialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct View {
    /// idle | checking | waiting | exchanging | paired | denied | expired | error
    pub pair_state: String,
    pub pair_message: String,
    pub user_code: Option<String>,
    pub verify_url: Option<String>,
    pub api_url: String,
    pub client_id: String,
    pub paired: bool,
    /// green | red, and why when red. The tray shows the same.
    pub health: String,
    pub health_reason: String,
    pub notifications: Vec<Note>,
    pub baseline: Option<String>,
    pub heartbeats: u64,
    pub endpoints_version: Option<String>,
    pub pairing_state: Option<String>,
    /// An API URL the server advertises that is not the pinned one.
    pub moved: Option<String>,
    pub chats_sent: u64,
    pub uploader: String,
    pub hook: String,
}

/// What the page signs in to the paired server with. The device key itself never leaves this process.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WebSession {
    pub api_base: String,
    pub token: String,
    pub expires_at: String,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Note {
    pub run_id: String,
    pub line: String,
    pub concept_name: String,
    pub quote: Option<String>,
    pub completed_at: String,
    pub opened: bool,
}

/// A recurring job: one run at a time, backoff after a failure, its problem shown when red.
struct Job {
    name: &'static str,
    period: Duration,
    next: Instant,
    fails: u32,
    problem: Option<String>,
}

impl Job {
    fn new(name: &'static str, period: Duration) -> Job {
        Job { name, period, next: Instant::now(), fails: 0, problem: None }
    }
    fn due(&self) -> bool {
        Instant::now() >= self.next
    }
    fn kick(&mut self) {
        self.next = Instant::now();
    }
    fn done(&mut self, r: Result<(), String>, base: Duration) {
        match r {
            Ok(()) => {
                self.fails = 0;
                self.problem = None;
                self.next = Instant::now() + self.period;
            }
            Err(why) => {
                eprintln!("{}: {why}", self.name);
                self.fails += 1;
                self.problem = Some(why);
                self.next = Instant::now() + (base * 2u32.pow(self.fails.min(8) - 1)).min(self.period);
            }
        }
    }
}

pub struct Periods {
    pub health: Duration,
    pub heartbeat: Duration,
    pub feed: Duration,
    pub chats: Duration,
    pub hook: Duration,
    pub backoff: Duration,
    pub uploader_interval: u64,
}

impl Periods {
    /// The Swift app's schedule; `LEARNER_TEST_MODE=1` runs it in seconds.
    pub fn from_env() -> Periods {
        let s = Duration::from_secs;
        if std::env::var("LEARNER_TEST_MODE").as_deref() == Ok("1") {
            Periods { health: s(2), heartbeat: s(3), feed: s(3), chats: s(3), hook: s(365 * 86400), backoff: s(1), uploader_interval: 2 }
        } else {
            Periods { health: s(8), heartbeat: s(300), feed: s(300), chats: s(3600), hook: s(6 * 3600), backoff: s(30), uploader_interval: 30 }
        }
    }
}

/// What the window asks for; the worker does it.
#[derive(Default)]
pub struct Inbox {
    pub start: Option<(String, String)>,
    /// Drop the pairing that waits for its approval.
    pub cancel: bool,
    pub open: Vec<String>,
}

pub struct Core {
    pub store: Store,
    pub view: Mutex<View>,
    pub inbox: Mutex<Inbox>,
    pub wizard: Wizard,
}

impl Core {
    pub fn new(store: Store) -> Arc<Core> {
        let pin: Option<Pin> = store.read(pairing::PIN);
        let paired = pin.is_some();
        let api_url = std::env::var("LEARNER_API_URL").ok().or(pin.as_ref().map(|p| p.api_url.clone())).unwrap_or_default();
        let client_id = std::env::var("LEARNER_CLIENT_ID").ok().or(pin.map(|p| p.client_id)).unwrap_or_else(default_client_id);
        let wizard = Wizard::load(&store, &api_url, &client_id, paired);
        let view = View {
            api_url,
            client_id,
            pair_state: "idle".into(),
            health: "red".into(),
            health_reason: "starting".into(),
            ..View::default()
        };
        Arc::new(Core { store, view: Mutex::new(view), inbox: Mutex::new(Inbox::default()), wizard })
    }

    pub fn snapshot(&self) -> View {
        self.view.lock().unwrap().clone()
    }

    fn set(&self, f: impl FnOnce(&mut View)) {
        f(&mut self.view.lock().unwrap());
    }

    /// Pair with this server under this name, in place of any pairing still waiting.
    pub fn request_pairing(&self, api_url: &str, client_id: &str) {
        self.wizard_pairing(api_url, client_id);
        self.set(|v| {
            v.api_url = api_url.into();
            v.client_id = client_id.into();
            v.pair_state = "checking".into();
        });
        self.inbox.lock().unwrap().start = Some((api_url.into(), client_id.into()));
    }

    /// An hour-long session as the device's owner, opened with the device key; None when not paired.
    pub fn web_session(&self) -> Result<Option<WebSession>, String> {
        let Some(pin) = self.store.read::<Pin>(pairing::PIN) else { return Ok(None) };
        let rpc = Rpc { base: rpc::normalized(&pin.api_url), key: pairing::secret_get(&pin.client_id)?, client_id: pin.client_id };
        let reply = rpc.call("createWebSession", json!({ "clientId": rpc.client_id }));
        let text = |name: &str| reply.body.get(name).and_then(Value::as_str).map(str::to_string);
        match (reply.ok(), text("token"), text("expiresAt")) {
            (true, Some(token), Some(expires_at)) => Ok(Some(WebSession { api_base: rpc.base, token, expires_at })),
            _ => Err(format!("the server opened no session for this app: {}", reply.describe())),
        }
    }

    pub fn cancel_pairing(&self) {
        let mut inbox = self.inbox.lock().unwrap();
        inbox.start = None;
        inbox.cancel = true;
    }

    /// The worker: never returns. `on_change` gets each new View (the tray follows it).
    pub fn run(self: Arc<Self>, on_change: impl Fn(&View)) {
        let p = Periods::from_env();
        let mut w = Worker {
            core: self.clone(),
            flow: self.store.read(pairing::PROGRESS),
            exchanged: None,
            token_kept: false,
            next_poll: Instant::now(),
            rpc: None,
            health: Job::new("Health", p.health),
            heartbeat: Job::new("Heartbeat", p.heartbeat),
            feed: Job::new("Mastery", p.feed),
            chats: Job::new("Archive", p.chats),
            hook: Job::new("ClaudeHook", p.hook),
            uploader: helpers::Uploader::default(),
            uploader_problem: None,
            feed_state: self.store.read(feed::FILE).unwrap_or_default(),
            ledger: self.store.read(chats::LEDGER).unwrap_or_default(),
            p,
        };
        if w.flow.is_some() {
            self.set(|v| v.pair_message = "resuming the pairing that was in progress".into());
        }
        let mut last = View::default();
        loop {
            w.tick();
            let v = self.snapshot();
            if v != last {
                on_change(&v);
                last = v;
            }
            std::thread::sleep(Duration::from_millis(250));
        }
    }
}

fn default_client_id() -> String {
    let id: String = platform::hostname().to_lowercase().chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).take(55).collect();
    let id = id.trim_matches('-');
    let suffix = platform::CLIENT_SUFFIX;
    if id.is_empty() { format!("{suffix}-desktop") } else { format!("{id}-{suffix}") }
}

struct Worker {
    core: Arc<Core>,
    flow: Option<Progress>,
    /// The key from an exchange whose storing failed, kept in memory only.
    exchanged: Option<String>,
    /// The approved session's token is in the Secret Service.
    token_kept: bool,
    next_poll: Instant,
    rpc: Option<Rpc>,
    health: Job,
    heartbeat: Job,
    feed: Job,
    chats: Job,
    hook: Job,
    uploader: helpers::Uploader,
    uploader_problem: Option<String>,
    feed_state: Feed,
    ledger: chats::Ledger,
    p: Periods,
}

/// The server asks for it and the person agreed. Never the release candidate: the sessions are real.
pub fn wants_uploader(required: bool, chosen: bool) -> bool {
    required && chosen && !channel::is_candidate()
}

impl Worker {
    fn tick(&mut self) {
        self.pairing();
        if self.rpc.is_none() && self.health.due() {
            self.load_rpc();
            if channel::is_candidate() {
                let _ = self.candidate_hook();
            }
        }
        let opens = std::mem::take(&mut self.core.inbox.lock().unwrap().open);
        for run_id in opens {
            if self.feed_state.open(&run_id) {
                self.save_feed();
                self.feed.kick();
            }
        }
        if let Some(rpc) = self.rpc.clone() {
            self.jobs(&rpc);
        }
        self.publish();
    }

    /// The release candidate's own hook file, for the pairing it has now (helpers.rs).
    fn candidate_hook(&mut self) -> Result<String, String> {
        let pin = self.rpc.as_ref().map(|rpc| Pin { api_url: rpc.base.clone(), client_id: rpc.client_id.clone() });
        let r = helpers::candidate_hook(&helpers::candidate_hook_file(), pin.as_ref());
        self.core.set(|v| v.hook = r.clone().unwrap_or_else(|e| e));
        r
    }

    /// The pinned server and its key (read again after a refusal).
    fn load_rpc(&mut self) {
        let Some(pin) = self.core.store.read::<Pin>(pairing::PIN) else { return };
        match pairing::secret_get(&pin.client_id) {
            Ok(key) => self.rpc = Some(Rpc { base: rpc::normalized(&pin.api_url), client_id: pin.client_id, key }),
            Err(why) => self.health.done(Err(why), self.p.backoff),
        }
    }

    fn pairing(&mut self) {
        let (start, cancel) = {
            let mut inbox = self.core.inbox.lock().unwrap();
            (inbox.start.take(), std::mem::take(&mut inbox.cancel))
        };
        // An approved pairing is past cancelling: it finishes.
        if cancel && !matches!(self.flow, Some(Progress::Exchanging { .. } | Progress::Confirming { .. })) {
            self.flow_ended("idle", String::new());
        }
        if let Some((url, id)) = start {
            self.core.set(|v| {
                v.pair_state = "checking".into();
                v.pair_message = format!("checking {url}");
                v.user_code = None;
                v.verify_url = None;
            });
            match pairing::start(&self.core.store, &url, &id, Utc::now().timestamp()) {
                Ok(p) => {
                    self.token_kept = false;
                    self.flow = Some(p);
                    self.next_poll = Instant::now();
                }
                Err(why) => self.flow_ended("error", why),
            }
        }
        let Some(p) = self.flow.clone() else { return };
        if Instant::now() < self.next_poll {
            return;
        }
        let next = match &p {
            Progress::Waiting { user_code, verification_uri, verification_uri_complete, .. } => {
                let link = verification_uri_complete.clone().unwrap_or(verification_uri.clone());
                self.core.set(|v| {
                    v.pair_state = "waiting".into();
                    v.pair_message.clear(); // the Pair screen says who approves the code
                    v.user_code = Some(user_code.clone());
                    v.verify_url = Some(link);
                });
                self.core.wizard_approve(user_code, false);
                pairing::after_poll(p.clone(), pairing::poll(&p), Utc::now().timestamp())
            }
            Progress::Exchanging { .. } | Progress::Confirming { .. } if p.token().is_empty() => {
                // Resumed after a restart: the token waits in the Secret Service.
                match pairing::token_get(p.target().1) {
                    Some(t) => {
                        self.token_kept = true;
                        let p = p.with_token(t);
                        if matches!(p, Progress::Confirming { .. }) {
                            return self.confirm(p);
                        }
                        Next::Exchange(p)
                    }
                    // Confirming with no token: the confirm went through and only the file was left.
                    None if matches!(p, Progress::Confirming { .. }) => return self.paired(&p),
                    None => Next::Restart,
                }
            }
            Progress::Confirming { .. } => return self.confirm(p.clone()),
            Progress::Exchanging { .. } => Next::Exchange(p.clone()),
        };
        match next {
            Next::Wait(p, secs) => {
                self.save_flow(&p);
                self.next_poll = Instant::now() + Duration::from_secs(secs);
            }
            Next::Exchange(p) => {
                if !self.token_kept {
                    // Just approved: the token goes to the Secret Service before the progress
                    // that points at it, and both before the exchange. A Secret Service that
                    // refuses is retried; the approval waits in memory meanwhile.
                    let (_, id) = p.target();
                    if let (Progress::Exchanging { access_token, .. }, id) = (&p, id.to_string()) {
                        if let Err(why) = pairing::token_set(&id, access_token) {
                            eprintln!("pairing: {why}; retrying");
                            self.core.set(|v| v.pair_message = format!("{why}; retrying"));
                            self.flow = Some(p);
                            self.next_poll = Instant::now() + self.p.backoff * 2;
                            return;
                        }
                    }
                    self.token_kept = true;
                }
                self.save_flow(&p);
                self.core.set(|v| {
                    v.pair_state = "exchanging".into();
                    v.pair_message = "approved; getting this device's key".into();
                });
                let previous: Option<Pin> = self.core.store.read(pairing::PIN);
                // A key already exchanged but not stored (the Secret Service refused) is
                // stored again, not exchanged again; a restart exchanges again (repeatable).
                let key = match self.exchanged.take() {
                    Some(k) => Ok(k),
                    None => pairing::exchange(&p),
                };
                let stored = key.and_then(|key| {
                    pairing::store_key(&self.core.store, &p, &key).map_err(|e| {
                        self.exchanged = Some(key);
                        (Kind::Transient, e)
                    })
                });
                match stored {
                    Ok(pin) => {
                        if previous.as_ref() != Some(&pin) {
                            // Another server or device: its feed starts afresh.
                            self.core.store.remove(feed::FILE);
                            self.feed_state = Feed::default();
                        }
                        let c = p.confirming();
                        self.save_flow(&c);
                        self.confirm(c);
                    }
                    Err((Kind::Transient, why)) => {
                        self.core.set(|v| v.pair_message = format!("{why}; trying again"));
                        self.next_poll = Instant::now() + self.p.backoff * 3;
                    }
                    Err((Kind::Auth, _)) => {
                        // The pairing session is gone (used or expired): a new code, as the contract says.
                        let (url, id) = (p.target().0.to_string(), p.target().1.to_string());
                        pairing::token_delete(&id);
                        self.core.inbox.lock().unwrap().start = Some((url, id));
                        self.flow = None;
                        self.core.store.remove(pairing::PROGRESS);
                    }
                    Err((_, why)) => self.flow_ended("error", format!("{why}; pair again")),
                }
            }
            Next::Restart => {
                let (url, id) = (p.target().0.to_string(), p.target().1.to_string());
                self.flow = None;
                self.core.store.remove(pairing::PROGRESS);
                self.core.inbox.lock().unwrap().start = Some((url, id));
            }
            Next::Denied => self.flow_ended("denied", "Pairing was denied".into()),
            Next::Expired => self.flow_ended("expired", "The code expired".into()),
            Next::Failed(why) => self.flow_ended("error", why),
        }
    }

    /// Ends the pairing session once the key is stored (repeated after a restart).
    fn confirm(&mut self, p: Progress) {
        self.core.set(|v| {
            v.pair_state = "exchanging".into();
            v.pair_message = "key stored; confirming".into();
        });
        match pairing::confirm(&p) {
            Ok(()) => self.paired(&p),
            Err((_, why)) => {
                self.flow = Some(p);
                self.core.set(|v| v.pair_message = format!("{why}; trying again"));
                self.next_poll = Instant::now() + self.p.backoff * 3;
            }
        }
    }

    fn paired(&mut self, p: &Progress) {
        let (api_url, client_id) = (p.target().0.to_string(), p.target().1.to_string());
        self.core.wizard_paired();
        pairing::done(&self.core.store, &client_id);
        self.flow = None;
        self.rpc = None;
        for j in [&mut self.heartbeat, &mut self.feed, &mut self.chats, &mut self.hook, &mut self.health] {
            j.kick();
            j.problem = None;
        }
        self.core.set(|v| {
            v.pair_state = "paired".into();
            v.pair_message = format!("paired with {api_url} as {client_id}");
            v.user_code = None;
            v.verify_url = None;
            v.heartbeats = 0;
            v.endpoints_version = None;
            v.pairing_state = None;
        });
    }

    fn save_flow(&mut self, p: &Progress) {
        // Written every time: the step in memory may never have reached the disk (a retry).
        if let Err(e) = self.core.store.write(pairing::PROGRESS, p) {
            eprintln!("pairing: could not save progress: {e}");
        }
        self.flow = Some(p.clone());
    }

    fn flow_ended(&mut self, state: &str, message: String) {
        if !message.is_empty() {
            eprintln!("pairing: {message}");
        }
        self.flow = None;
        self.core.store.remove(pairing::PROGRESS);
        self.core.set(|v| {
            v.pair_state = state.into();
            v.pair_message = message;
            v.user_code = None;
            v.verify_url = None;
        });
    }

    fn jobs(&mut self, rpc: &Rpc) {
        let base = self.p.backoff;
        if self.health.due() {
            let r = rpc::check_server(&rpc.base).map_err(|e| format!("learner-server: {e}"));
            self.health.done(r, base);
        }
        if self.heartbeat.due() {
            let r = self.beat(rpc);
            self.heartbeat.done(r, base);
        }
        if self.feed.due() {
            let store = self.core.store.clone();
            let r = feed::run(rpc, &mut self.feed_state, Utc::now(), &mut |f| {
                let _ = store.write(feed::FILE, f);
            });
            self.feed.done(r.map(|_| ()), base);
        }
        if native::take_chats_ready() | imports::take_ready() {
            self.chats.kick();
        }
        // The chat archive is the person's own: the release candidate leaves it.
        if self.chats.due() && !channel::is_candidate() {
            let store = self.core.store.clone();
            let r = chats::sweep(rpc, &chats::root(), &mut self.ledger, &mut |l| {
                let _ = store.write(chats::LEDGER, l);
            });
            if let Ok(n) = r {
                self.core.set(|v| v.chats_sent += n as u64);
            }
            self.chats.done(r.map(|_| ()), base);
        }
        if self.hook.due() && channel::is_candidate() {
            let r = self.candidate_hook();
            self.hook.done(r.map(|_| ()), base);
        } else if self.hook.due() {
            let pin = Pin { api_url: rpc.base.clone(), client_id: rpc.client_id.clone() };
            let chosen = self.core.wizard.answers();
            let providers: Vec<&str> = [("claude", chosen.hook_claude), ("agy", chosen.hook_agy)].iter().filter(|p| p.1).map(|p| p.0).collect();
            let r: Result<Vec<String>, String> = providers.iter().map(|p| helpers::install_hook(&pin, p)).collect();
            let r = r.map(|done| if done.is_empty() { "off (your choice in setup)".to_string() } else { done.join(" · ") });
            self.core.set(|v| v.hook = r.clone().unwrap_or_else(|e| e));
            self.hook.done(r.map(|_| ()), base);
        }
        let endpoints: Option<Value> = self.core.store.read(pairing::ENDPOINTS);
        let required = endpoints.as_ref().and_then(|e| e.pointer("/uploader/required")).and_then(Value::as_bool).unwrap_or(false);
        let want = wants_uploader(required, self.core.wizard.answers().uploader);
        let pin = Pin { api_url: rpc.base.clone(), client_id: rpc.client_id.clone() };
        let state_dir = self.core.store.path("uploader");
        let problem = self.uploader.supervise(want, &pin, &rpc.key, &state_dir, self.p.uploader_interval).or_else(|| {
            let status: Option<Value> = want.then(|| Store::at(state_dir.clone()).read("status.json")).flatten();
            helpers::uploader_problem(status.as_ref())
        });
        self.uploader_problem = problem.clone();
        self.core.set(|v| {
            v.uploader = match (required, want) {
                (_, true) => problem.unwrap_or("running".into()),
                (true, false) => "off (your choice in setup)".into(),
                _ => "off (the server reads this machine's sessions)".into(),
            }
        });
        if [&self.health, &self.heartbeat, &self.feed, &self.chats].iter().any(|j| j.problem.as_deref().is_some_and(|p| p.contains("HTTP 401") || p.contains("HTTP 403"))) {
            // The key was refused: read it again from the Secret Service next tick.
            self.rpc = None;
        }
    }

    /// recordAppHeartbeat with the pairing report; a reply whose endpointsVersion is not the
    /// one held refetches getPairingEndpoints and beats again at once.
    fn beat(&mut self, rpc: &Rpc) -> Result<(), String> {
        let held: Option<Value> = self.core.store.read(pairing::ENDPOINTS);
        let held_version = held.as_ref().and_then(|e| e.get("endpointsVersion")).cloned().unwrap_or(Value::Null);
        let mut input = json!({
            "clientId": rpc.client_id,
            "appVersion": format!("{}-{}", platform::NAME, env!("CARGO_PKG_VERSION")),
            "captureState": "stopped",
            "outboxDepth": self.feed_state.queue.len(),
            "detail": { "platform": platform::NAME },
            "pairing": { "apiUrlInUse": rpc.base, "endpointsVersionHeld": held_version, "hostname": platform::hostname(), "services": [] },
        });
        native::add_to_heartbeat(&mut input);
        let r = rpc.call("recordAppHeartbeat", input);
        if !r.ok() {
            return Err(format!("heartbeat: {}", r.describe()));
        }
        self.core.set(|v| v.heartbeats += 1);
        let version = r.body.get("endpointsVersion").cloned().unwrap_or(Value::Null);
        if version != held_version {
            let e = rpc.call("getPairingEndpoints", json!({ "clientId": rpc.client_id }));
            if !e.ok() {
                return Err(format!("getPairingEndpoints: {}", e.describe()));
            }
            self.core.store.write(pairing::ENDPOINTS, &e.body).map_err(|e| e.to_string())?;
            self.heartbeat.period = Duration::ZERO; // beat again now, so the server sees the version held
            return Ok(());
        }
        self.heartbeat.period = Periods::from_env().heartbeat;
        // The pairing state shown is the server's verdict at the last fetch; until it reads
        // `ok` (the beat that carried the new version came after that fetch), fetch it again.
        if held.as_ref().and_then(|e| e.pointer("/device/pairingState")).and_then(Value::as_str) != Some("ok") {
            let e = rpc.call("getPairingEndpoints", json!({ "clientId": rpc.client_id }));
            if e.ok() {
                self.core.store.write(pairing::ENDPOINTS, &e.body).map_err(|e| e.to_string())?;
            }
        }
        Ok(())
    }

    fn save_feed(&self) {
        let _ = self.core.store.write(feed::FILE, &self.feed_state);
    }

    fn publish(&mut self) {
        let endpoints: Option<Value> = self.core.store.read(pairing::ENDPOINTS);
        let pin: Option<Pin> = self.core.store.read(pairing::PIN);
        let s = |p: &str| endpoints.as_ref().and_then(|e| e.pointer(p)).and_then(Value::as_str).map(str::to_string);
        let moved = s("/api/base").map(|b| rpc::normalized(&b)).filter(|b| pin.as_ref().is_some_and(|p| rpc::normalized(&p.api_url) != *b));
        let reason = if pin.is_none() {
            Some("not paired".to_string())
        } else if self.rpc.is_none() {
            Some(self.health.problem.clone().unwrap_or(format!("no device key in the {}", platform::KEY_STORE)))
        } else {
            [&self.health, &self.heartbeat, &self.feed, &self.chats, &self.hook]
                .iter()
                .find_map(|j| j.problem.as_ref().map(|p| format!("{}: {p}", j.name)))
                .or(self.uploader_problem.clone())
                .or_else(native::problem)
        };
        let notes = self
            .feed_state
            .shown
            .iter()
            .map(|g| Note {
                run_id: g.run_id.clone(),
                line: g.line(),
                concept_name: g.concept_name.clone(),
                quote: g.quote.clone(),
                completed_at: g.completed_at.clone(),
                opened: self.feed_state.opened.contains(&g.run_id),
            })
            .collect();
        let baseline = self.feed_state.baseline.as_ref().and_then(feed::baseline_line);
        self.core.set(|v| {
            v.paired = pin.is_some();
            if let Some(p) = &pin {
                if v.pair_state == "idle" {
                    v.pair_state = "paired".into();
                    v.pair_message = format!("paired with {} as {}", p.api_url, p.client_id);
                }
            }
            v.health = if reason.is_some() { "red" } else { "green" }.into();
            v.health_reason = reason.unwrap_or_default();
            v.notifications = notes;
            v.baseline = baseline;
            v.endpoints_version = s("/endpointsVersion");
            v.pairing_state = s("/device/pairingState");
            v.moved = moved;
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_failing_job_backs_off_and_recovers() {
        let mut j = Job::new("T", Duration::from_secs(300));
        j.done(Err("down".into()), Duration::from_secs(1));
        assert_eq!(j.problem.as_deref(), Some("down"));
        assert!(!j.due());
        j.done(Ok(()), Duration::from_secs(1));
        assert!(j.problem.is_none());
        assert_eq!(j.fails, 0);
    }

    #[test]
    fn the_default_client_id_is_a_valid_device_id() {
        assert!(pairing::valid_client_id(&default_client_id()));
    }
}
