//! The Learner app: the web UI (apps/web) in a window, and what a page cannot do itself.
//! `learner-desktop` runs it (window and tray); `learner-desktop key <clientId>` prints the
//! device key from the key store, which is how the live-feedback hook reads it.
//!
//! Written once by `pikku app native init`, ours since. The plugins in
//! `frontends.learner.native` are initialised in pikku.rs, which pikku rewrites.

mod channel;
mod chats;
mod core;
mod feed;
mod helpers;
mod imports;
mod native;
mod pairing;
mod pikku;
mod platform;
mod rpc;
mod screenpipe;
mod store;
mod wizard;

use crate::core::{Core, View, WebSession};
use crate::wizard::{Answers, WizardView};
use std::os::unix::io::AsRawFd;
use std::sync::Arc;
use tauri::image::Image;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Manager, State};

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

/// Off the main thread: it calls the server.
#[tauri::command(async)]
fn web_session(core: State<Arc<Core>>) -> Result<Option<WebSession>, String> {
    core.web_session()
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

fn show(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

pub fn run() {
    let context = tauri::generate_context!();
    channel::start(&context.config().identifier);
    let candidate = channel::is_candidate();
    let name = context.package_info().name.clone();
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

    let store = store::Store::from_env().unwrap_or_else(|why| {
        eprintln!("{why}");
        std::process::exit(4);
    });
    // One app per config folder: a second one would race the first on every file. Held until `run` ends.
    let lock = std::fs::File::create(store.path("app.lock")).expect("config folder is writable");
    let alone = unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } == 0;

    // A second launch shows the window that is already open, and ends (in `build`, so before `setup`).
    let builder = tauri::Builder::default().plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| show(app)));
    pikku::plugins(builder)
        .plugin(platform::autostart())
        .plugin(tauri_plugin_opener::init())
        // Closing the window keeps the app in the tray, as the menu-bar app.
        .on_window_event(|w, e| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = e {
                api.prevent_close();
                let _ = w.hide();
            }
        })
        .invoke_handler(tauri::generate_handler![
            view, start_pairing, open_notification, web_session, wizard_view, wizard_next, wizard_do, native::native_status, native::native_command,
            imports::chat_imports_status, imports::chat_imports_set, imports::chat_imports_file,
            screenpipe::screenpipe_open
        ])
        .manage(Core::new(store))
        .setup(move |app| {
            if !alone {
                eprintln!("another {name} already runs on this config folder");
                std::process::exit(3);
            }
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.set_title(&name);
            }
            let core = app.state::<Arc<Core>>().inner().clone();
            let green = Image::from_bytes(include_bytes!("../icons/green.png"))?;
            let red = Image::from_bytes(include_bytes!("../icons/red.png"))?;
            let open = MenuItem::with_id(app, "show", format!("Open {name}"), true, None::<&str>)?;
            let login = platform::login_item(app.handle())?;
            let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&open, &login, &quit])?;
            let tray = TrayIconBuilder::with_id("health")
                .icon(red.clone())
                .tooltip(format!("{name}: starting"))
                .menu(&menu)
                .on_menu_event(|app, e| match e.id.as_ref() {
                    "show" => show(app),
                    "quit" => app.exit(0),
                    _ => {}
                })
                .build(app)?;
            native::start(core.store.clone());
            imports::start(core.store.clone());
            screenpipe::watch(app.handle(), menu, core.store.clone())?;
            core.wizard_resume();
            std::thread::spawn(move || {
                core.run(move |v| {
                    let text = if v.health == "green" { format!("{name}: OK") } else { format!("{name}: {}", v.health_reason) };
                    let _ = tray.set_icon(Some(if v.health == "green" { green.clone() } else { red.clone() }));
                    let _ = tray.set_title(platform::tray_title(&text, candidate));
                    let _ = tray.set_tooltip(Some(&text));
                })
            });
            Ok(())
        })
        .build(context)
        .expect("Learner failed to start")
        .run(platform::on_run_event);
}
