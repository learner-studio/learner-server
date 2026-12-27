//! First-run setup: which server, its details, this machine's parts, a review, pairing.
//! The wizard holds the answers and the screen (`setup.json`, saved before every change of
//! screen, so a kill reopens on the same one) and never installs anything itself: the server
//! is `learner-setup`'s work (`$LEARNER_SETUP_BIN`, else beside this executable), called as
//!
//!   learner-setup --json --dry-run <flags>    the plan, one JSON object
//!   learner-setup --json --yes <flags>        the work, one JSON event per line
//!   learner-setup --approve-code CODE <flags> approves this app's code on the server it installed
//!
//! The hook and the uploader are always `--hook none --uploader no` there: after pairing the
//! app runs them with its own device key (core.rs), so one machine is one device.

use crate::{channel, imports, native};
use crate::core::Core;
use crate::store::Store;
use crate::{pairing, platform, rpc};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::io::{BufRead, BufReader, Read};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};

const FILE: &str = "setup.json";
const LOG_LINES: usize = 300;
/// Why the helper's features cannot be chosen on a Mac whose app was built without the helper.
const NO_HELPER: &str = "Not in this build of the app.";

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub enum Where {
    #[default]
    Ssh,
    Existing,
    Local,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub enum Screen {
    #[default]
    Server,
    Details,
    Machine,
    Review,
    Pair,
    /// Setup is over: the main view.
    Done,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Answers {
    pub server: Where,
    pub ssh_host: String,
    pub admin_email: String,
    /// ssh: the API's URL, as this machine will reach it.
    pub public_url: String,
    /// existing: the API's URL.
    pub existing_url: String,
    pub grading: bool,
    /// The optional parts (`Part::id`) the user left out.
    pub without: Vec<String>,
    /// The other ones that server can have; filled in here (`wizard_next`), not by the pages.
    pub with: Vec<String>,
    pub device_name: String,
    pub hook_claude: bool,
    pub hook_agy: bool,
    pub uploader: bool,
    pub coaching: bool,
    /// Import the data exports the person requests from ChatGPT and Claude.
    pub chat_imports: bool,
    /// Also fetch new chats every hour with the person's browser sign-in.
    pub chats: bool,
}

impl Default for Answers {
    fn default() -> Answers {
        Answers {
            server: Where::Ssh,
            ssh_host: String::new(),
            admin_email: String::new(),
            public_url: String::new(),
            existing_url: String::new(),
            grading: false,
            without: vec![],
            with: vec![],
            device_name: String::new(),
            hook_claude: true,
            hook_agy: false,
            uploader: true,
            coaching: false,
            chat_imports: false,
            chats: false,
        }
    }
}

impl Answers {
    fn trimmed(mut self) -> Answers {
        for s in [&mut self.ssh_host, &mut self.admin_email, &mut self.device_name] {
            *s = s.trim().to_string();
        }
        for s in [&mut self.public_url, &mut self.existing_url] {
            *s = rpc::normalized(s);
        }
        self
    }

    /// What is missing or wrong on `screen`, as the user should read it.
    fn problem(&self, screen: Screen) -> Option<&'static str> {
        let bad_url = |u: &str| !pairing::valid_url(u);
        match (screen, self.server) {
            (Screen::Details, Where::Existing) if bad_url(&self.existing_url) => {
                Some("Enter the server's API URL, starting with https:// or http://, for example https://learner.example.org/learner-api.")
            }
            (Screen::Details, Where::Ssh) if self.ssh_host.is_empty() || self.ssh_host.starts_with('-') || self.ssh_host.contains(char::is_whitespace) => {
                Some("Enter the SSH host as you would type it after ssh, for example me@server.example.org.")
            }
            (Screen::Details, Where::Ssh | Where::Local) if !self.admin_email.contains('@') || self.admin_email.contains(char::is_whitespace) => {
                Some("Enter the email address of the server's admin.")
            }
            (Screen::Details, Where::Ssh) if bad_url(&self.public_url) => {
                Some("Enter the URL where this app will reach the server's API, for example https://learner.example.org/learner-api.")
            }
            (Screen::Machine, _) if !pairing::valid_client_id(&self.device_name) => {
                Some("The name takes lowercase letters, digits and dashes, and starts with a letter or digit.")
            }
            _ => None,
        }
    }

    /// Whether the server has every part that background grading needs.
    fn can_grade(&self, offers: Option<&Offers>) -> bool {
        offers.map(|o| o.of(self.server)).is_none_or(|o| o.grading.requires.iter().all(|id| !self.without.contains(id) && o.parts.iter().any(|p| p.id == *id)))
    }

    /// The flags `./install.sh --help` lists, for the server these answers describe.
    fn flags(&self) -> Vec<String> {
        let mut f: Vec<&str> = match self.server {
            Where::Ssh => vec!["--server", "ssh", "--ssh-host", &self.ssh_host, "--admin-email", &self.admin_email, "--public-url", &self.public_url],
            Where::Local => vec!["--server", "local", "--admin-email", &self.admin_email],
            Where::Existing => vec!["--server", "existing", "--server-url", &self.existing_url],
        };
        if self.server != Where::Existing {
            f.extend(["--schedules", if self.grading { "on" } else { "off" }]);
        }
        f.extend(["--hook", "none", "--uploader", "no"]);
        let mut f: Vec<String> = f.into_iter().map(str::to_string).collect();
        if self.server != Where::Existing {
            // Both are said: a server remembers what it was set up without.
            f.extend(self.without.iter().map(|id| format!("--without-{id}")));
            f.extend(self.with.iter().map(|id| format!("--with-{id}")));
        }
        f.extend(self.chat_tools());
        f
    }

    /// What the two chat choices need on this Mac (`--mac-features`), or nothing.
    fn chat_tools(&self) -> Vec<String> {
        let on: Vec<&str> = [("imports", self.chat_imports), ("chats", self.chats)].iter().filter(|c| c.1).map(|c| c.0).collect();
        if on.is_empty() { vec![] } else { vec!["--mac-features".into(), on.join(",")] }
    }

    /// Whether `learner-setup` has anything to do.
    fn installs(&self) -> bool {
        self.server != Where::Existing || self.chat_imports || self.chats
    }

    /// The server's URL when `learner-setup` does not name one.
    fn url(&self) -> String {
        match self.server {
            Where::Ssh => self.public_url.clone(),
            Where::Existing => self.existing_url.clone(),
            Where::Local => "http://127.0.0.1:3010".into(),
        }
    }

    /// What the app itself does once the server is there, for the review.
    fn afterwards(&self) -> Vec<String> {
        let mut then = vec![format!("Pair this machine with the server, as “{}”", self.device_name)];
        if self.hook_claude {
            then.push("Turn on live feedback in Claude Code, for every session of yours".into());
        }
        if self.hook_agy {
            then.push("Turn on live feedback in Antigravity CLI, for every session of yours".into());
        }
        if self.uploader && self.server != Where::Local {
            then.push("Send this machine's Claude and Codex sessions to the server while the app runs".into());
        }
        if self.coaching {
            then.push("Turn on coaching while you talk; macOS then asks to use the microphone".into());
        }
        if self.chat_imports {
            then.push("Import each ChatGPT or Claude data export that arrives in your Downloads folder and send its chats to the server".into());
        }
        if self.chats {
            then.push("Fetch your new ChatGPT and Claude chats every hour with your browser sign-in and send them to the server".into());
        }
        then
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
#[serde(rename_all = "camelCase", default)]
struct Saved {
    screen: Screen,
    /// The helper's features were chosen in this run of setup: applied once, when paired.
    features: bool,
    answers: Answers,
    /// The parts (ids) this server was set up without, as its last plan said.
    left_out: Vec<String>,
    /// The user said go and `learner-setup` has not finished: a restart goes on.
    running: bool,
    /// `learner-setup` installed the server of these answers, so it can approve our code.
    installed: bool,
    /// The URL being paired with.
    url: String,
}

impl Saved {
    /// Takes answers that say no more than the server can do.
    fn answer(&mut self, mut answers: Answers, offers: Option<&Offers>) {
        answers.grading &= answers.can_grade(offers);
        if let Some(offers) = offers {
            answers.with = offers.of(answers.server).parts.iter().map(|p| p.id.clone()).filter(|id| !answers.without.contains(id)).collect();
        }
        if (self.answers.server, &self.answers.ssh_host) != (answers.server, &answers.ssh_host) {
            self.left_out.clear();
        }
        self.installed &= self.answers.flags() == answers.flags(); // another server: not installed yet
        self.answers = answers;
    }

    /// The server says which parts it was set up without. One the user has not been told of is
    /// switched off; one switched on after that stays on. True: the answers changed.
    fn told(&mut self, left_out: Vec<String>, offers: Option<&Offers>) -> bool {
        let mut answers = self.answers.clone();
        answers.without.extend(left_out.iter().filter(|id| !self.left_out.contains(id) && !self.answers.without.contains(id)).cloned());
        self.left_out = left_out;
        let changed = answers.without != self.answers.without;
        if changed {
            self.answer(answers, offers);
        }
        changed
    }
}

#[derive(Serialize, Clone, Debug, Default, PartialEq)]
pub struct Step {
    id: String,
    title: String,
    detail: String,
    /// "" | start | done | failed
    state: String,
    message: String,
}

/// A part of a server, as the setup tool describes it.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(default)]
pub struct Part {
    id: String,
    name: String,
    cost: String,
    needs: String,
    /// What stops working without it.
    without: String,
    /// "installed" | "leftOut" | "new", once the server has answered.
    #[serde(skip_serializing)]
    state: String,
}

/// What one choice of server takes, from the setup tool.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(default)]
pub struct Offer {
    /// What has to be there first.
    needs: Vec<String>,
    /// Always installed; None when nothing is.
    base: Option<Part>,
    /// Installed unless left out.
    parts: Vec<Part>,
    /// What a server there cannot have.
    unavailable: Vec<Part>,
    grading: Grading,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(default)]
pub struct Grading {
    /// Ids of the parts it does not work without.
    requires: Vec<String>,
}

#[derive(Serialize, Clone, Debug, Default, PartialEq)]
pub struct Offers {
    ssh: Offer,
    existing: Offer,
    local: Offer,
}

impl Offers {
    fn of(&self, server: Where) -> &Offer {
        match server {
            Where::Ssh => &self.ssh,
            Where::Existing => &self.existing,
            Where::Local => &self.local,
        }
    }
}

#[derive(Serialize, Clone, Debug, Default, PartialEq)]
struct Work {
    /// loading | ready | blocked (no plan) | running | failed | done
    state: &'static str,
    steps: Vec<Step>,
    notes: Vec<String>,
    problem: String,
    log: Vec<String>,
}

impl Work {
    fn log(&mut self, line: &str) {
        self.log.push(line.to_string());
        let over = self.log.len().saturating_sub(LOG_LINES);
        self.log.drain(..over);
    }

    /// One line of `--json --yes`. Some(result) when it is the last one.
    fn event(&mut self, line: &str) -> Option<Result<Option<String>, String>> {
        let Ok(e) = serde_json::from_str::<Value>(line) else {
            self.log(line);
            return None;
        };
        let s = |k: &str| e.get(k).and_then(Value::as_str).unwrap_or_default().to_string();
        match s("event").as_str() {
            "step" => {
                let (id, state, message) = (s("id"), s("state"), s("message"));
                if !self.steps.iter().any(|x| x.id == id) {
                    self.steps.push(Step { id: id.clone(), title: id.clone(), ..Step::default() });
                }
                if let Some(x) = self.steps.iter_mut().find(|x| x.id == id) {
                    x.state = state;
                    x.message = message;
                }
                None
            }
            "result" if e.get("ok").and_then(Value::as_bool) == Some(true) => Some(Ok(Some(s("serverUrl")).filter(|u| !u.is_empty()))),
            "result" => Some(Err(Some(s("problem")).filter(|p| !p.is_empty()).unwrap_or("the setup tool gave no reason".into()))),
            _ => {
                self.log(&s("line"));
                None
            }
        }
    }
}

/// The app approving its own code on the server it installed.
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
struct Approval {
    /// "" | running | done | failed
    state: &'static str,
    message: String,
    #[serde(skip)]
    code: String,
}

#[derive(Default)]
struct State {
    saved: Saved,
    work: Work,
    /// None: not known yet.
    offers: Option<Offers>,
    /// What the two chat choices would install, each with its full text.
    chat_tools: Vec<Step>,
    approval: Approval,
    /// Raised by every new plan or run: an older one's result is dropped.
    turn: u64,
}

pub struct Wizard(Mutex<State>);

impl Wizard {
    /// `url` and `name` prefill the answers; an app that is already paired starts on its main view.
    pub fn load(store: &Store, url: &str, name: &str, paired: bool) -> Wizard {
        let saved = store.read(FILE).unwrap_or_else(|| Saved {
            screen: if paired { Screen::Done } else { Screen::Server },
            answers: Answers { existing_url: url.into(), device_name: name.into(), ..Answers::default() },
            ..Saved::default()
        });
        Wizard(Mutex::new(State { saved, ..State::default() }))
    }

    pub fn answers(&self) -> Answers {
        self.0.lock().unwrap().saved.answers.clone()
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WizardView {
    screen: Screen,
    answers: Answers,
    os: &'static str,
    helper_blocked: Option<&'static str>,
    /// The release candidate: one choice of server, and the choices that read real data off (channel.rs).
    candidate: bool,
    installed: bool,
    left_out: Vec<String>,
    offers: Option<Offers>,
    chat_tools: Vec<Step>,
    work: Work,
    afterwards: Vec<String>,
    approval: Approval,
}

pub fn setup_bin() -> Result<PathBuf, String> {
    let bin = match std::env::var_os("LEARNER_SETUP_BIN") {
        Some(b) => PathBuf::from(b),
        None => std::env::current_exe().map_err(|e| e.to_string())?.with_file_name("learner-setup"),
    };
    if bin.is_file() {
        Ok(bin)
    } else {
        Err(format!("The setup tool is missing: there is no {}. Install the app again, then retry.", bin.display()))
    }
}

/// `learner-setup args`, dying with this app. Its parent-death signal follows the thread that
/// spawns it, so that thread must stay until the child has exited.
fn setup(args: &[&str], flags: &[String]) -> Result<Command, String> {
    if channel::is_candidate() {
        return Err(channel::EXISTING_SERVER_ONLY.into());
    }
    let mut cmd = Command::new(setup_bin()?);
    cmd.args(args).args(flags).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    platform::die_with_parent(&mut cmd);
    Ok(cmd)
}

fn last_line(bytes: &[u8]) -> Option<String> {
    String::from_utf8_lossy(bytes).lines().rev().find(|l| !l.trim().is_empty()).map(|l| l.trim().to_string())
}

/// What `learner-setup --json --dry-run` answers. It describes the server (`Offer`) even when it has no plan.
fn dry_run(flags: &[String]) -> Result<Value, String> {
    let out = setup(&["--json", "--dry-run"], flags)?.output().map_err(|e| format!("The setup tool did not start: {e}"))?;
    last_line(&out.stdout)
        .and_then(|l| serde_json::from_str(&l).ok())
        .or_else(|| serde_json::from_slice(&out.stdout).ok())
        .ok_or_else(|| format!("The setup tool gave no plan: {}", last_line(&out.stderr).unwrap_or(out.status.to_string())))
}

/// What a server there takes, asked before its details are known. An answer that is missing says
/// nothing; the review then says what is wrong with the setup tool.
fn offer(server: &str) -> Offer {
    let reply = dry_run(&["--server", server, "--hook", "none", "--uploader", "no"].map(str::to_string)).unwrap_or_default();
    serde_json::from_value(reply).unwrap_or_default()
}

/// The steps of a dry run's answer.
fn steps(reply: &Value) -> Vec<Step> {
    let text = |s: &Value, k: &str| s[k].as_str().unwrap_or_default().to_string();
    reply["steps"].as_array().into_iter().flatten().map(|s| Step { id: text(s, "id"), title: text(s, "title"), detail: text(s, "detail"), ..Step::default() }).collect()
}

type Plan = Result<(Vec<Step>, Vec<String>), String>;

/// The plan: (steps, notes), or why there is none; and the parts the server was set up without,
/// once it has answered.
fn plan(answers: &Answers) -> (Plan, Option<Vec<String>>) {
    if answers.server == Where::Existing {
        // Nothing to install: only that it answers.
        let found = rpc::check_server(&answers.existing_url)
            .map(|_| Default::default())
            .map_err(|e| format!("No Learner server answers at {} ({e}). Check the URL and that the server runs, then try again.", answers.existing_url));
        if found.is_err() || !answers.installs() {
            return (found, None);
        }
    }
    let reply = match dry_run(&answers.flags()) {
        Ok(reply) => reply,
        Err(why) => return (Err(why), None),
    };
    let parts = serde_json::from_value::<Offer>(reply.clone()).unwrap_or_default().parts;
    let left_out = parts.iter().any(|p| !p.state.is_empty()).then(|| parts.into_iter().filter(|p| p.state == "leftOut").map(|p| p.id).collect());
    if reply["ok"] != Value::Bool(true) {
        return (Err(reply["problem"].as_str().unwrap_or_default().to_string()), left_out);
    }
    (Ok((steps(&reply), serde_json::from_value(reply["notes"].clone()).unwrap_or_default())), left_out)
}

impl Core {
    pub fn wizard_view(&self) -> WizardView {
        let s = self.wizard.0.lock().unwrap();
        let candidate = channel::is_candidate();
        WizardView {
            screen: s.saved.screen,
            // Its only choice of server is chosen from the start.
            answers: Answers { server: if candidate { Where::Existing } else { s.saved.answers.server }, ..s.saved.answers.clone() },
            candidate,
            os: std::env::consts::OS,
            helper_blocked: if channel::is_candidate() { Some(channel::TEST_DATA_ONLY) } else { (!native::available()).then_some(NO_HELPER) },
            installed: s.saved.installed,
            left_out: s.saved.left_out.clone(),
            offers: s.offers.clone(),
            chat_tools: s.chat_tools.clone(),
            work: s.work.clone(),
            afterwards: s.saved.answers.afterwards().into_iter().chain(channel::is_candidate().then(|| channel::TEST_DATA_ONLY.into())).collect(),
            approval: s.approval.clone(),
        }
    }

    fn wizard_save(&self, s: &mut State, change: impl FnOnce(&mut Saved)) -> Result<(), String> {
        let mut next = s.saved.clone();
        change(&mut next);
        self.store.write(FILE, &next).map_err(|e| format!("Could not save the setup in {}: {e}", self.store.dir.display()))?;
        s.saved = next;
        Ok(())
    }

    /// At launch: go on where the last run stopped.
    pub fn wizard_resume(self: &Arc<Self>) {
        let saved = self.wizard.0.lock().unwrap().saved.clone();
        if saved.screen != Screen::Done {
            self.wizard_offers();
        }
        match saved.screen {
            Screen::Review if saved.running => {
                let _ = self.wizard_run();
            }
            Screen::Review => self.wizard_plan(),
            // A pairing in flight goes on by itself (core.rs).
            Screen::Pair if !self.store.path(pairing::PROGRESS).exists() => {
                let v = self.snapshot();
                self.request_pairing(if saved.url.is_empty() { &v.api_url } else { &saved.url }, &saved.answers.device_name);
            }
            _ => {}
        }
    }

    pub fn wizard_next(self: &Arc<Self>, answers: Answers) -> Result<(), String> {
        let mut answers = answers.trimmed();
        answers.coaching &= native::available();
        answers.chats &= native::available();
        answers.chat_imports &= cfg!(target_os = "macos");
        if channel::is_candidate() {
            if answers.server != Where::Existing {
                return Err(channel::EXISTING_SERVER_ONLY.into());
            }
            // No hook for every session either: a chat is flagged to it one by one (helpers.rs).
            (answers.uploader, answers.chat_imports, answers.hook_claude, answers.hook_agy) = (false, false, false, false);
        }
        let mut s = self.wizard.0.lock().unwrap();
        if let Some(why) = answers.problem(s.saved.screen) {
            return Err(why.into());
        }
        let to = match s.saved.screen {
            Screen::Server => Screen::Details,
            Screen::Details => Screen::Machine,
            Screen::Machine => Screen::Review,
            other => other,
        };
        let offers = s.offers.clone();
        self.wizard_save(&mut s, |v| {
            if v.screen == Screen::Machine {
                v.features = native::available();
            }
            v.answer(answers, offers.as_ref());
            v.screen = to;
        })?;
        drop(s);
        if to == Screen::Review {
            self.wizard_plan();
        }
        Ok(())
    }

    pub fn wizard_back(self: &Arc<Self>) -> Result<(), String> {
        let mut s = self.wizard.0.lock().unwrap();
        if s.saved.running {
            return Err("Setup is running. Wait until it has finished.".into());
        }
        let to = match s.saved.screen {
            Screen::Details => Screen::Server,
            Screen::Machine => Screen::Details,
            Screen::Review => Screen::Machine,
            Screen::Pair => Screen::Review,
            other => other,
        };
        let left = s.saved.screen;
        self.wizard_save(&mut s, |v| v.screen = to)?;
        drop(s);
        if left == Screen::Pair {
            self.cancel_pairing();
            self.wizard_plan();
        }
        Ok(())
    }

    /// "Run setup again" (from the main view), with the answers of last time.
    pub fn wizard_restart(self: &Arc<Self>) -> Result<(), String> {
        self.wizard_offers();
        self.wizard_save(&mut self.wizard.0.lock().unwrap(), |v| {
            v.screen = Screen::Server;
            v.answers.coaching = native::has("coach");
            v.answers.chats = native::has("chats");
            v.answers.chat_imports = imports::on();
        })
    }

    /// Leaves a repeated setup; the pairing there is stays as it is.
    pub fn wizard_cancel(&self) -> Result<(), String> {
        let mut s = self.wizard.0.lock().unwrap();
        if s.saved.running || !self.snapshot().paired {
            return Err("Setup has to finish first.".into());
        }
        self.wizard_save(&mut s, |v| {
            v.screen = Screen::Done;
            v.features = false;
        })?;
        drop(s);
        self.cancel_pairing();
        Ok(())
    }

    /// Asks what each choice of server takes.
    fn wizard_offers(self: &Arc<Self>) {
        let core = self.clone();
        std::thread::spawn(move || {
            let offers = Offers { ssh: offer("ssh"), existing: offer("existing"), local: offer("local") };
            core.wizard.0.lock().unwrap().offers = Some(offers);
            if cfg!(target_os = "macos") {
                let flags = ["--server", "skip", "--hook", "none", "--uploader", "no"].into_iter().chain(["--mac-features", "imports,chats"]).map(str::to_string);
                let tools = dry_run(&flags.collect::<Vec<_>>()).map(|reply| steps(&reply)).unwrap_or_default();
                core.wizard.0.lock().unwrap().chat_tools = tools;
            }
        });
    }

    /// Asks for the plan again (on the review screen).
    pub fn wizard_plan(self: &Arc<Self>) {
        let mut s = self.wizard.0.lock().unwrap();
        if s.saved.running {
            return;
        }
        s.turn += 1;
        s.work = Work { state: "loading", ..Work::default() };
        let (turn, answers, core) = (s.turn, s.saved.answers.clone(), self.clone());
        std::thread::spawn(move || {
            let (found, left_out) = plan(&answers);
            let mut s = core.wizard.0.lock().unwrap();
            if s.turn != turn {
                return;
            }
            if let Some(ids) = left_out.filter(|_| s.saved.screen == Screen::Review) {
                let (mut changed, offers) = (false, s.offers.clone());
                let saved = core.wizard_save(&mut s, |v| changed = v.told(ids, offers.as_ref()));
                if let Err(problem) = saved {
                    s.work = Work { state: "blocked", problem, ..Work::default() };
                    return;
                }
                if changed {
                    drop(s);
                    return core.wizard_plan(); // with what is switched off now
                }
            }
            s.work = match found {
                Ok((steps, notes)) => Work { state: "ready", steps, notes, ..Work::default() },
                Err(problem) => Work { state: "blocked", problem, ..Work::default() },
            };
        });
    }

    /// The user's go (and Retry): the server's install, then pairing.
    pub fn wizard_run(self: &Arc<Self>) -> Result<(), String> {
        let mut s = self.wizard.0.lock().unwrap();
        if s.saved.screen != Screen::Review || s.work.state == "running" {
            return Ok(());
        }
        let answers = s.saved.answers.clone();
        if !answers.installs() {
            drop(s);
            self.request_pairing(&answers.url(), &answers.device_name);
            return Ok(());
        }
        self.wizard_save(&mut s, |v| v.running = true)?;
        s.turn += 1;
        s.work.state = "running";
        s.work.problem.clear();
        for x in &mut s.work.steps {
            x.state.clear();
            x.message.clear();
        }
        let core = self.clone();
        std::thread::spawn(move || {
            let result = core.wizard_work(&answers).map(|url| url.unwrap_or(answers.url()));
            let mut s = core.wizard.0.lock().unwrap();
            let saved = match &result {
                Ok(url) => core.wizard_save(&mut s, |v| {
                    v.running = false;
                    v.installed = answers.server != Where::Existing;
                    v.left_out.retain(|id| answers.without.contains(id));
                    v.screen = Screen::Pair;
                    v.url = url.clone();
                }),
                Err(_) => core.wizard_save(&mut s, |v| v.running = false),
            };
            match result.and_then(|url| saved.map(|_| url)) {
                Ok(url) => {
                    s.work.state = "done";
                    drop(s);
                    core.request_pairing(&url, &answers.device_name);
                }
                Err(problem) => {
                    s.saved.running = false;
                    s.work.state = "failed";
                    s.work.problem = problem;
                }
            }
        });
        Ok(())
    }

    /// Runs `learner-setup --json --yes` to its end, its events shown as they come.
    fn wizard_work(self: &Arc<Self>, answers: &Answers) -> Result<Option<String>, String> {
        if self.wizard.0.lock().unwrap().work.steps.is_empty() {
            // Resumed after a restart: the steps' titles come from the plan.
            if let (Ok((steps, notes)), _) = plan(answers) {
                let mut s = self.wizard.0.lock().unwrap();
                s.work.steps = steps;
                s.work.notes = notes;
            }
        }
        let mut child = setup(&["--json", "--yes"], &answers.flags())?.spawn().map_err(|e| format!("The setup tool did not start: {e}"))?;
        let errors = child.stderr.take().map(|err| {
            let core = self.clone();
            std::thread::spawn(move || {
                let mut last = None;
                for line in BufReader::new(err).lines().map_while(Result::ok).filter(|l| !l.trim().is_empty()) {
                    core.wizard.0.lock().unwrap().work.log(&line);
                    last = Some(line);
                }
                last
            })
        });
        let mut result = None;
        for line in BufReader::new(child.stdout.take().expect("piped")).lines().map_while(Result::ok) {
            result = self.wizard.0.lock().unwrap().work.event(&line).or(result);
        }
        let status = child.wait().map_err(|e| e.to_string())?;
        let last = errors.and_then(|t| t.join().ok()).flatten();
        result.unwrap_or_else(|| Err(format!("The setup tool stopped before it finished ({status}{})", last.map(|l| format!(": {l}")).unwrap_or_default())))
    }

    /// The app waits for `code` to be approved: when this setup installed the server it does so
    /// itself, once per code (`again`: the user's Try again).
    pub fn wizard_approve(self: &Arc<Self>, code: &str, again: bool) {
        let mut s = self.wizard.0.lock().unwrap();
        if !s.saved.installed || s.saved.screen != Screen::Pair || s.approval.state == "running" || (s.approval.code == code && !again) {
            return;
        }
        s.approval = Approval { state: "running", message: String::new(), code: code.to_string() };
        let (code, flags, core) = (code.to_string(), s.saved.answers.flags(), self.clone());
        std::thread::spawn(move || {
            let run = || -> Result<(), String> {
                let mut child = setup(&["--approve-code", &code], &flags)?.stdout(Stdio::null()).spawn().map_err(|e| e.to_string())?;
                let mut err = Vec::new();
                let _ = child.stderr.take().expect("piped").read_to_end(&mut err);
                let status = child.wait().map_err(|e| e.to_string())?;
                if status.success() { Ok(()) } else { Err(last_line(&err).unwrap_or(status.to_string())) }
            };
            let done = run();
            let mut s = core.wizard.0.lock().unwrap();
            s.approval.state = if done.is_ok() { "done" } else { "failed" };
            s.approval.message = done.err().unwrap_or_default();
        });
    }

    /// The pairing form was sent (or setup got there): the wizard is on its Pair screen.
    pub fn wizard_pairing(&self, url: &str, name: &str) {
        let mut s = self.wizard.0.lock().unwrap();
        let _ = self.wizard_save(&mut s, |v| {
            v.screen = Screen::Pair;
            v.answers.device_name = name.to_string();
            v.url = url.to_string();
            if !v.installed {
                v.answers.server = Where::Existing;
                v.answers.existing_url = url.to_string();
            }
        });
    }

    /// Paired. Saved before the pairing's own progress goes, so a kill between them resumes it.
    pub fn wizard_paired(&self) {
        let mut s = self.wizard.0.lock().unwrap();
        if s.saved.features {
            let a = &s.saved.answers;
            if let Err(why) = native::choose(&[("coach", a.coaching), ("chats", a.chats)]) {
                eprintln!("setup: the macOS helper: {why}");
            }
            if let Err(why) = imports::set(a.chat_imports) {
                eprintln!("setup: the export import: {why}");
            }
        }
        let done = self.wizard_save(&mut s, |v| {
            v.screen = Screen::Done;
            v.features = false;
        });
        if let Err(why) = done {
            eprintln!("setup: {why}");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ssh() -> Answers {
        Answers {
            ssh_host: "me@server.example.org".into(),
            admin_email: "admin@example.org".into(),
            public_url: "https://learner.example.org/learner-api".into(),
            device_name: "laptop".into(),
            ..Answers::default()
        }
    }

    #[test]
    fn the_release_candidate_starts_nothing_that_reads_the_persons_data() {
        std::env::set_var("LEARNER_NATIVE_BIN", "/bin/sh"); // a helper is there, as in the other test
        crate::channel::AS_CANDIDATE.set(true);
        assert!(!native::available(), "the macOS helper: coaching, screenpipe, the chat export");
        assert!(!crate::core::wants_uploader(true, true), "the transcript uploader");
        assert_eq!(imports::chat_imports_file("/any/export.zip".into()), Err(crate::channel::TEST_DATA_ONLY.into()));
        let dir = tempfile::tempdir().unwrap();
        let core = Core::new(crate::store::Store::at(dir.path().into()));
        let mut s = core.wizard.0.lock().unwrap();
        core.wizard_save(&mut s, |v| v.screen = Screen::Machine).unwrap();
        drop(s);
        // It installs no server, here or over SSH, and never runs the setup tool.
        let asked = Answers { uploader: true, coaching: true, chats: true, chat_imports: true, hook_claude: true, hook_agy: true, ..ssh() };
        for server in [Where::Ssh, Where::Local] {
            assert_eq!(core.wizard_next(Answers { server, ..asked.clone() }), Err(crate::channel::EXISTING_SERVER_ONLY.into()));
        }
        assert_eq!(setup(&["--json", "--yes"], &[]).err(), Some(crate::channel::EXISTING_SERVER_ONLY.into()));
        assert_eq!(imports::chat_imports_set(true), Err(crate::channel::TEST_DATA_ONLY.into()));
        assert!(core.wizard_view().candidate && core.wizard_view().answers.server == Where::Existing);
        core.wizard_next(Answers { server: Where::Existing, existing_url: "https://rc.example.test".into(), ..asked }).unwrap();
        let view = core.wizard_view();
        let a = &view.answers;
        assert!(!a.uploader && !a.coaching && !a.chats && !a.chat_imports && !a.hook_claude && !a.hook_agy, "every choice shows off");
        assert!(!view.afterwards.iter().any(|line| line.contains("every session")), "no hook for every session");
        assert_eq!(view.helper_blocked, Some(crate::channel::TEST_DATA_ONLY));
        assert_eq!(view.afterwards.last().map(String::as_str), Some(crate::channel::TEST_DATA_ONLY));
    }

    #[test]
    fn the_helper_choices_are_applied_once_when_paired() {
        std::env::set_var("LEARNER_NATIVE_BIN", "/bin/sh"); // any program there is: only the choice is tested
        let dir = tempfile::tempdir().unwrap();
        let store = crate::store::Store::at(dir.path().into());
        native::start(store.clone());
        let core = Core::new(store);
        let mut s = core.wizard.0.lock().unwrap();
        core.wizard_save(&mut s, |v| v.screen = Screen::Machine).unwrap();
        drop(s);
        core.wizard_next(Answers { coaching: true, chats: true, ..ssh() }).unwrap();
        assert!(!native::has("coach") && !native::has("chats"), "nothing is on before pairing");
        core.wizard_paired();
        assert!(native::has("coach") && native::has("chats"));
        // Switched off elsewhere, then paired again without setup: it stays off.
        native::choose(&[("coach", false)]).unwrap();
        core.wizard_pairing("https://learner.example.org/learner-api", "laptop");
        core.wizard_paired();
        assert!(!native::has("coach") && native::has("chats"));
    }

    #[test]
    fn each_screen_asks_for_what_its_choice_needs() {
        assert_eq!(ssh().problem(Screen::Details), None);
        assert!(Answers { ssh_host: "-oProxyCommand=x".into(), ..ssh() }.problem(Screen::Details).unwrap().contains("SSH host"));
        assert!(Answers { public_url: String::new(), ..ssh() }.problem(Screen::Details).unwrap().contains("URL"));
        assert!(Answers { admin_email: "me".into(), ..ssh() }.problem(Screen::Details).unwrap().contains("email"));
        assert!(Answers { server: Where::Local, public_url: String::new(), ..ssh() }.problem(Screen::Details).is_none());
        assert!(Answers { server: Where::Existing, ..ssh() }.problem(Screen::Details).is_some());
        assert!(Answers { device_name: "My Mac".into(), ..ssh() }.problem(Screen::Machine).is_some());
    }

    #[test]
    fn every_part_is_said_to_the_setup_tool_on_or_off() {
        let said = |a: Answers| a.flags().into_iter().filter(|f| f.starts_with("--with")).collect::<Vec<_>>();
        let chosen = Answers { without: vec!["growthbook".into()], with: vec!["embeddings".into()], ..ssh() };
        assert_eq!(said(chosen.clone()), ["--without-growthbook", "--with-embeddings"]);
        assert!(said(Answers { server: Where::Existing, ..chosen }).is_empty());
    }

    #[test]
    fn the_chat_export_has_its_tools_installed_even_when_the_server_already_runs() {
        let existing = Answers { server: Where::Existing, ..ssh() };
        assert!(!existing.installs() && !existing.flags().contains(&"--mac-features".to_string()));
        let imports = Answers { chat_imports: true, ..existing.clone() };
        assert!(imports.installs() && imports.flags().ends_with(&["--mac-features".to_string(), "imports".to_string()]));
        let both = Answers { chats: true, ..imports };
        assert!(both.flags().ends_with(&["--mac-features".to_string(), "imports,chats".to_string()]));
    }

    #[test]
    fn grading_needs_the_parts_the_plan_names() {
        let grading = Grading { requires: vec!["embeddings".into()] };
        let with = Offer { parts: vec![Part { id: "embeddings".into(), ..Part::default() }], grading: grading.clone(), ..Offer::default() };
        let offers = Offers { ssh: with, local: Offer { grading, ..Offer::default() }, ..Offers::default() };
        assert!(ssh().can_grade(Some(&offers)));
        assert!(!Answers { without: vec!["embeddings".into()], ..ssh() }.can_grade(Some(&offers)));
        assert!(!Answers { server: Where::Local, ..ssh() }.can_grade(Some(&offers)), "a server that cannot have it");
    }

    #[test]
    fn a_part_the_server_was_set_up_without_starts_off_and_the_user_can_switch_it_on() {
        let part = |id: &str| Part { id: id.into(), ..Part::default() };
        let offers = Offers { ssh: Offer { parts: vec![part("embeddings"), part("growthbook")], ..Offer::default() }, ..Offers::default() };
        let mut saved = Saved { answers: ssh(), ..Saved::default() };
        assert!(saved.told(vec!["growthbook".into()], Some(&offers)));
        assert_eq!((saved.answers.without.clone(), saved.answers.with.clone()), (vec!["growthbook".to_string()], vec!["embeddings".to_string()]));
        assert!(!saved.told(vec!["growthbook".into()], Some(&offers)), "told once");
        saved.answer(ssh(), Some(&offers)); // switched on
        assert!(!saved.told(vec!["growthbook".into()], Some(&offers)));
        assert_eq!(saved.answers.with, ["embeddings", "growthbook"]);
        saved.answer(Answers { ssh_host: "other.example.org".into(), ..ssh() }, Some(&offers));
        assert!(saved.told(vec!["growthbook".into()], Some(&offers)), "another server");
    }

    #[test]
    fn events_move_the_steps_and_the_last_one_is_the_result() {
        let mut w = Work { steps: vec![Step { id: "build".into(), title: "Build".into(), ..Step::default() }], ..Work::default() };
        assert!(w.event(r#"{"event":"step","id":"build","state":"start"}"#).is_none());
        assert!(w.event(r#"{"event":"log","line":"compiling"}"#).is_none());
        assert!(w.event("not json").is_none());
        assert!(w.event(r#"{"event":"step","id":"build","state":"failed","message":"disk full"}"#).is_none());
        assert_eq!((w.steps[0].state.as_str(), w.steps[0].message.as_str()), ("failed", "disk full"));
        assert_eq!(w.log, ["compiling", "not json"]);
        assert_eq!(w.event(r#"{"event":"result","ok":false,"problem":"disk full"}"#), Some(Err("disk full".into())));
        assert_eq!(w.event(r#"{"event":"result","ok":true,"serverUrl":"https://x"}"#), Some(Ok(Some("https://x".into()))));
    }

    #[test]
    fn the_first_launch_opens_the_wizard_and_a_paired_app_does_not() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::at(dir.path().to_path_buf());
        let screen = |paired| Wizard::load(&store, "", "laptop", paired).0.lock().unwrap().saved.screen;
        assert_eq!((screen(false), screen(true)), (Screen::Server, Screen::Done));
        store.write(FILE, &Saved { screen: Screen::Machine, answers: ssh(), ..Saved::default() }).unwrap();
        assert_eq!(screen(false), Screen::Machine);
    }
}
