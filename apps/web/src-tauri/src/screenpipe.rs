//! What the user is told when coaching or capture cannot use screenpipe, which they install
//! themselves. The helper checks it (apps/desktop/README.md, `screenpipe` in `state`); the
//! Settings card, the tray and one notification say it, each with the way to fix it.

use crate::native;
use crate::store::Store;
use serde::Serialize;
use std::process::Command;
use std::sync::LazyLock;
use std::time::{Duration, Instant};
use tauri::menu::{Menu, MenuItem};
use tauri::{AppHandle, Manager, Wry};
use tauri_plugin_notification::{Action, ActionType, NotificationExt};
use tauri_plugin_opener::OpenerExt;

/// The publisher's page. The web UI reads the same file.
static PAGE: LazyLock<String> = LazyLock::new(|| {
    let links: serde_json::Value = serde_json::from_str(include_str!("../../src/lib/screenpipe.json")).expect("screenpipe.json is JSON");
    links["page"].as_str().expect("screenpipe.json has a page").to_string()
});
/// The reason the user was last notified of; gone once screenpipe works.
const FILE: &str = "screenpipe-told.json";
const ID: &str = "screenpipe";
/// screenpipe may still be starting, or restarting after its own update.
const SETTLE: Duration = Duration::from_secs(60);

#[derive(Debug, PartialEq, Serialize)]
pub struct Warning {
    reason: &'static str,
    pub text: &'static str,
    button: &'static str,
}

const WARNINGS: [Warning; 3] = [
    Warning {
        reason: "not_installed",
        text: "Coaching and capture need screenpipe, which is not installed. Install it yourself from its publisher's page.",
        button: "Install screenpipe",
    },
    Warning {
        reason: "not_running",
        text: "Coaching and capture need screenpipe, and it is not answering. Open it and check that it is signed in.",
        button: "Open screenpipe",
    },
    Warning {
        reason: "not_reading",
        text: "screenpipe does not let Learner read it. In screenpipe's own settings, switch off \"Require API Authentication\".",
        button: "Show what to do",
    },
];

/// None: it works, or it is not known yet.
pub fn warning(state: Option<&str>) -> Option<&'static Warning> {
    WARNINGS.iter().find(|w| Some(w.reason) == state)
}

/// Decides when to notify: once per reason, until screenpipe has worked again.
struct Told {
    reason: Option<String>,
    since: Option<(String, Instant)>,
}

impl Told {
    /// `state` is None while nothing is known: the helper is off, or has not looked yet.
    fn due(&mut self, state: Option<&str>, now: Instant) -> bool {
        let Some(state) = state else {
            self.since = None;
            return false;
        };
        if warning(Some(state)).is_none() {
            (self.reason, self.since) = (None, None);
            return false;
        }
        if self.reason.as_deref() == Some(state) {
            return false;
        }
        if self.since.as_ref().is_none_or(|(s, _)| s != state) {
            self.since = Some((state.into(), now));
        }
        let settled = state == "not_installed" || self.since.as_ref().is_some_and(|(_, at)| now - *at >= SETTLE);
        if settled {
            self.reason = Some(state.into());
        }
        settled
    }
}

/// Keeps the tray's menu entry and sends the notification, until the app ends.
pub fn watch(app: &AppHandle, menu: Menu<Wry>, store: Store) -> tauri::Result<()> {
    let item = MenuItem::with_id(app, ID, "", true, None::<&str>)?;
    app.on_menu_event(|app, e| {
        if e.id.as_ref() == ID {
            fix(app);
        }
    });
    // Before the first notification: only then are its clicks reported.
    let clicked = app.clone();
    let _ = app.notification().on_action(move |a| {
        if a.notification().and_then(|n| n.action_type_id()).is_some_and(|id| id.starts_with(ID)) {
            fix(&clicked);
        }
    });
    let types = WARNINGS.iter().map(|w| ActionType::builder(type_id(w)).actions(vec![Action::builder("fix", w.button).build()]).build());
    let _ = app.notification().register_action_types(types.collect());

    let app = app.clone();
    std::thread::spawn(move || {
        let mut told = Told { reason: store.read(FILE), since: None };
        let mut shown = None;
        loop {
            let state = native::screenpipe();
            let now = warning(state.as_deref());
            if now != shown {
                let done = match now {
                    Some(w) => item.set_text(w.button).and_then(|()| if shown.is_none() { menu.insert(&item, 0) } else { Ok(()) }),
                    None => menu.remove(&item),
                };
                if let Err(e) = done {
                    eprintln!("screenpipe: the tray menu: {e}");
                }
                shown = now;
            }
            let before = told.reason.clone();
            if told.due(state.as_deref(), Instant::now()) {
                if let Some(w) = now {
                    notify(&app, w);
                }
            }
            if told.reason != before {
                if let Err(e) = store.write(FILE, &told.reason) {
                    eprintln!("screenpipe: {FILE}: {e}");
                }
            }
            std::thread::sleep(Duration::from_secs(1));
        }
    });
    Ok(())
}

fn type_id(w: &Warning) -> String {
    format!("{ID}-{}", w.reason)
}

fn notify(app: &AppHandle, w: &Warning) {
    if let Err(e) = app.notification().builder().title("Learner needs screenpipe").body(w.text).action_type_id(type_id(w)).show() {
        eprintln!("screenpipe: the notification: {e}");
    }
}

/// Does what is wrong now asks for; with nothing wrong any more, shows the window.
fn fix(app: &AppHandle) {
    let done = match warning(native::screenpipe().as_deref()).map(|w| w.reason) {
        Some("not_installed") => app.opener().open_url(PAGE.as_str(), None::<&str>).map_err(|e| e.to_string()),
        Some("not_running") => screenpipe_open(),
        reason => {
            crate::show(app);
            // The page's router follows popstate; Settings says what to do.
            let settings = "history.pushState(null, '', '/learner/app/settings'); dispatchEvent(new PopStateEvent('popstate'))";
            match app.get_webview_window("main") {
                Some(w) if reason.is_some() => w.eval(settings).map_err(|e| e.to_string()),
                _ => Ok(()),
            }
        }
    };
    if let Err(e) = done {
        eprintln!("screenpipe: {e}");
    }
}

/// Opens the installed app, wherever it is.
#[tauri::command(async)]
pub fn screenpipe_open() -> Result<(), String> {
    let out = Command::new("open").args(["-b", "screenpi.pe"]).output().map_err(|e| format!("could not open screenpipe: {e}"))?;
    if out.status.success() {
        return Ok(());
    }
    Err(format!("could not open screenpipe: {}", String::from_utf8_lossy(&out.stderr).trim()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_user_is_told_once_until_it_works_again() {
        let mut told = Told { reason: None, since: None };
        let start = Instant::now();
        let at = |s: u64| start + Duration::from_secs(s);
        assert!(told.due(Some("not_installed"), at(0)));
        assert!(!told.due(Some("not_installed"), at(500)));
        // Installed but not opened: that is news, after the time a start may take.
        assert!(!told.due(Some("not_running"), at(501)));
        assert!(told.due(Some("not_running"), at(561)));
        // The app or the helper restarts: nothing is known, and nothing is forgotten.
        assert!(!told.due(None, at(600)));
        assert!(!told.due(Some("not_running"), at(700)));
        // It works, then restarts for less than a minute.
        assert!(!told.due(Some("ok"), at(800)));
        assert!(!told.due(Some("not_running"), at(900)));
        assert!(!told.due(Some("ok"), at(930)));
        assert!(!told.due(Some("not_running"), at(1000)));
        assert!(told.due(Some("not_running"), at(1060)));
    }

    #[test]
    fn the_page_is_the_publishers() {
        assert!(PAGE.starts_with("https://screenpipe.com/"));
    }
}
