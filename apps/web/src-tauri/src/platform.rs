//! What differs between macOS and Linux, in one place: where files go, what the key store is
//! called, how a child dies with the app, the tray's text, opening at login and the Dock.

use std::path::PathBuf;
use std::process::Command;
use tauri::menu::CheckMenuItem;
use tauri::{AppHandle, RunEvent};
use tauri_plugin_autostart::ManagerExt;

#[cfg(target_os = "macos")]
mod names {
    pub const NAME: &str = "macos";
    pub const CLIENT_SUFFIX: &str = "mac";
    pub const KEY_STORE: &str = "Keychain";
}
#[cfg(not(target_os = "macos"))]
mod names {
    pub const NAME: &str = "linux";
    pub const CLIENT_SUFFIX: &str = "linux";
    pub const KEY_STORE: &str = "Secret Service";
}
pub use names::*;

/// The app's files when `$LEARNER_CONFIG_DIR` is not set. The release candidate has its own.
pub fn config_dir(candidate: bool) -> PathBuf {
    if cfg!(target_os = "macos") {
        return crate::store::home().join("Library/Application Support").join(if candidate { "Learner RC" } else { "Learner" });
    }
    let config = std::env::var_os("XDG_CONFIG_HOME").map(PathBuf::from).unwrap_or_else(|| crate::store::home().join(".config"));
    config.join(if candidate { "learner-rc" } else { "learner" })
}

pub fn hostname() -> String {
    let mut buf = [0u8; 256];
    // SAFETY: the length leaves the last byte 0, so the name always ends.
    unsafe { libc::gethostname(buf.as_mut_ptr().cast(), buf.len() - 1) };
    let end = buf.iter().position(|b| *b == 0).unwrap_or(0);
    String::from_utf8_lossy(&buf[..end]).trim().trim_end_matches(".local").to_string()
}

/// The child is stopped (SIGTERM) when this process dies, however it dies.
#[cfg(target_os = "linux")]
pub fn die_with_parent(cmd: &mut Command) -> &mut Command {
    use std::os::unix::process::CommandExt;
    // SAFETY: prctl is async-signal-safe and touches no Rust state.
    unsafe {
        cmd.pre_exec(|| {
            libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGTERM);
            Ok(())
        })
    }
}

/// macOS has no PR_SET_PDEATHSIG: a small watcher, forked beside the child, waits for the
/// app's exit (then stops the child) or the child's own (then just ends).
#[cfg(target_os = "macos")]
pub fn die_with_parent(cmd: &mut Command) -> &mut Command {
    use std::os::unix::process::CommandExt;
    // SAFETY: between fork and exec only async-signal-safe system calls run, on the stack.
    unsafe {
        cmd.pre_exec(|| {
            let (app, child) = (libc::getppid(), libc::getpid());
            match libc::fork() {
                -1 => Err(std::io::Error::last_os_error()),
                0 => watch(app, child),
                _ => Ok(()),
            }
        })
    }
}

#[cfg(target_os = "macos")]
unsafe fn watch(app: libc::pid_t, child: libc::pid_t) -> ! {
    // Holding the child's pipes (Rust's exec-status pipe among them) would block the app.
    for fd in 0..libc::getdtablesize() {
        libc::close(fd);
    }
    // Its own group: a signal sent to the app's group must not end the watcher first.
    libc::setpgid(0, 0);
    let queue = libc::kqueue();
    for pid in [child, app] {
        let mut event: libc::kevent = std::mem::zeroed();
        event.ident = pid as libc::uintptr_t;
        event.filter = libc::EVFILT_PROC;
        event.flags = libc::EV_ADD;
        event.fflags = libc::NOTE_EXIT;
        if libc::kevent(queue, &event, 1, std::ptr::null_mut(), 0, std::ptr::null()) == -1 {
            // Already gone.
            if pid == app {
                libc::kill(child, libc::SIGTERM);
            }
            libc::_exit(0);
        }
    }
    let mut out: libc::kevent = std::mem::zeroed();
    while libc::kevent(queue, std::ptr::null(), 0, &mut out, 1, std::ptr::null()) < 1 {}
    if out.ident == app as libc::uintptr_t {
        libc::kill(child, libc::SIGTERM);
    }
    libc::_exit(0)
}

/// Text beside the tray icon. The macOS menu bar has no room for it: the icon's colour and
/// its tooltip say the same there, and only the release candidate says what it is, "RC".
pub fn tray_title(text: &str, candidate: bool) -> Option<&str> {
    if cfg!(target_os = "macos") {
        return candidate.then_some("RC");
    }
    Some(text)
}

pub fn autostart() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    tauri_plugin_autostart::init(tauri_plugin_autostart::MacosLauncher::LaunchAgent, None)
}

/// The tray's "Open at login": a LaunchAgent on macOS, an autostart entry on Linux.
pub fn login_item(app: &AppHandle) -> tauri::Result<CheckMenuItem<tauri::Wry>> {
    let on = app.autolaunch().is_enabled().unwrap_or(false);
    let item = CheckMenuItem::with_id(app, "login", "Open at login", true, on, None::<&str>)?;
    let shown = item.clone();
    app.on_menu_event(move |app, e| {
        if e.id.as_ref() == "login" {
            let login = app.autolaunch();
            let done = if login.is_enabled().unwrap_or(false) { login.disable() } else { login.enable() };
            if let Err(e) = done {
                eprintln!("open at login: {e}");
            }
            let _ = shown.set_checked(login.is_enabled().unwrap_or(false));
        }
    });
    Ok(item)
}

/// A click on the Dock icon (or opening the app again) shows the hidden window.
pub fn on_run_event(app: &AppHandle, event: RunEvent) {
    #[cfg(target_os = "macos")]
    if let RunEvent::Reopen { .. } = event {
        use tauri::Manager;
        if let Some(w) = app.get_webview_window("main") {
            let _ = w.show();
            let _ = w.set_focus();
        }
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (app, event);
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Stdio;
    use std::time::{Duration, Instant};

    #[test]
    fn this_machine_has_a_name() {
        assert!(!hostname().is_empty());
    }

    /// The test binary runs itself as the "app": it starts a `sleep`, prints its pid and is
    /// killed with SIGKILL. The sleep must go too.
    #[test]
    fn a_child_dies_with_a_killed_app() {
        if std::env::var_os("LEARNER_TEST_PARENT").is_some() {
            let child = die_with_parent(Command::new("sleep").arg("60")).spawn().unwrap();
            println!("\nchild={}", child.id());
            std::thread::sleep(Duration::from_secs(60));
            return;
        }
        let mut app = Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "platform::tests::a_child_dies_with_a_killed_app", "--nocapture"])
            .env("LEARNER_TEST_PARENT", "1")
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let lines = std::io::BufRead::lines(std::io::BufReader::new(app.stdout.take().unwrap()));
        let pid: i32 = lines.map_while(Result::ok).find_map(|l| l.strip_prefix("child=")?.parse().ok()).unwrap();
        let alive = || unsafe { libc::kill(pid, 0) } == 0;
        assert!(alive());
        app.kill().unwrap();
        app.wait().unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        while alive() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(50));
        }
        assert!(!alive(), "the child outlived the app");
    }

    #[test]
    fn a_child_that_ends_is_seen_to_end() {
        let started = Instant::now();
        let out = die_with_parent(Command::new("echo").arg("hi").stdout(Stdio::piped())).spawn().unwrap().wait_with_output().unwrap();
        assert_eq!(out.stdout, b"hi\n");
        assert!(started.elapsed() < Duration::from_secs(5));
    }
}
