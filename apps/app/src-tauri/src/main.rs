//! The Learner app for macOS and Linux. `learner-desktop` runs the app (window + tray);
//! `learner-desktop key <clientId>` prints the device key from the key store, which is
//! how the Claude Code hook reads it.

mod chats;
mod core;
mod feed;
mod helpers;
mod pairing;
mod platform;
mod rpc;
mod store;
mod wizard;

use crate::core::{Core, View};
use crate::wizard::{Answers, WizardView};
use std::os::unix::io::AsRawFd;
use std::sync::Arc;
use tauri::image::Image;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{Manager, State};

#[tauri::command]
fn view(core: State<Arc<Core>>) -> View {
    core.snapshot()
}

#[tauri::command]
fn start_pairing(core: State<Arc<Core>>, api_url: String, client_id: String) {
    core.request_pairing(api_url.trim(), client_id.trim());
}

#[tauri::command]
fn open_notification(core: State<Arc<Core>>, run_id: String) {
    core.inbox.lock().unwrap().open.push(run_id);
}

#[tauri::command]
fn wizard_view(core: State<Arc<Core>>) -> WizardView {
    core.wizard_view()
}

#[tauri::command]
fn wizard_next(core: State<Arc<Core>>, answers: Answers) -> Result<(), String> {
    core.wizard_next(answers)
}

/// The wizard's buttons that carry no answers.
#[tauri::command]
fn wizard_do(core: State<Arc<Core>>, action: &str) -> Result<(), String> {
    match action {
        "back" => core.wizard_back(),
        "run" => core.wizard_run(),
        "restart" => core.wizard_restart(),
        "cancel" => core.wizard_cancel(),
        "plan" => Ok(core.wizard_plan()),
        "approve" => Ok(core.snapshot().user_code.iter().for_each(|code| core.wizard_approve(code, true))),
        other => Err(format!("no such action: {other}")),
    }
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.get(1).map(String::as_str) == Some("key") {
        let Some(id) = args.get(2) else {
            eprintln!("usage: learner-desktop key <clientId>");
            std::process::exit(2);
        };
        match pairing::secret_get(id) {
            Ok(k) => println!("{k}"),
            Err(e) => {
                eprintln!("{e}");
                std::process::exit(1);
            }
        }
        return;
    }

    let store = store::Store::from_env();
    // One app per config folder: a second one would race the first on every file.
    let lock = std::fs::File::create(store.path("app.lock")).expect("config folder is writable");
    if unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
        eprintln!("another Learner already runs on {}", store.dir.display());
        std::process::exit(3);
    }
    let core = Core::new(store);

    tauri::Builder::default()
        .plugin(platform::autostart())
        .manage(core.clone())
        // Closing the window keeps the app in the tray, as the menu-bar app.
        .on_window_event(|w, e| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = e {
                api.prevent_close();
                let _ = w.hide();
            }
        })
        .invoke_handler(tauri::generate_handler![view, start_pairing, open_notification, wizard_view, wizard_next, wizard_do])
        .setup(move |app| {
            let green = Image::from_bytes(include_bytes!("../icons/green.png"))?;
            let red = Image::from_bytes(include_bytes!("../icons/red.png"))?;
            let show = MenuItem::with_id(app, "show", "Open Learner", true, None::<&str>)?;
            let login = platform::login_item(app.handle())?;
            let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
            let tray = TrayIconBuilder::with_id("health")
                .icon(red.clone())
                .tooltip("Learner: starting")
                .menu(&Menu::with_items(app, &[&show, &login, &quit])?)
                .on_menu_event(|app, e| match e.id.as_ref() {
                    "show" => {
                        if let Some(w) = app.get_webview_window("main") {
                            let _ = w.show();
                            let _ = w.set_focus();
                        }
                    }
                    "quit" => app.exit(0),
                    _ => {}
                })
                .build(app)?;
            core.wizard_resume();
            std::thread::spawn(move || {
                core.run(move |v| {
                    let text = if v.health == "green" { "Learner: OK".to_string() } else { format!("Learner: {}", v.health_reason) };
                    let _ = tray.set_icon(Some(if v.health == "green" { green.clone() } else { red.clone() }));
                    let _ = tray.set_title(platform::tray_title(&text));
                    let _ = tray.set_tooltip(Some(&text));
                })
            });
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("Learner failed to start")
        .run(platform::on_run_event);
}
