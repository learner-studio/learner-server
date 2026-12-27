//! Which app this is: Learner, or its release candidate "Learner RC". The candidate keeps a
//! key-store entry and a folder of its own, so it starts unpaired and never reads or writes
//! what the app in daily use holds.

use std::io::ErrorKind;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

static CANDIDATE: AtomicBool = AtomicBool::new(false);

/// Only the release candidate has this identifier. It comes from `tauri.rc.conf.json`,
/// which a build adds when LEARNER_CHANNEL is `rc`.
pub fn start(identifier: &str) {
    CANDIDATE.store(identifier.ends_with(".rc"), Ordering::Relaxed);
}

pub fn is_candidate() -> bool {
    #[cfg(test)]
    if AS_CANDIDATE.get() {
        return true;
    }
    CANDIDATE.load(Ordering::Relaxed)
}

// One test's thread as the release candidate; the other tests stay the app.
#[cfg(test)]
thread_local!(pub static AS_CANDIDATE: std::cell::Cell<bool> = const { std::cell::Cell::new(false) });

/// The release candidate stays on blank data: by itself it reads and sends nothing of the
/// person's (sessions, chats, exports, the microphone, screenpipe). A chat that chose `rc`
/// and what a test sends to its server are another matter.
/// It installs no server and touches none: `learner-setup` is never run by it (wizard.rs).
pub const EXISTING_SERVER_ONLY: &str = "The release candidate pairs with a server that already exists.";
pub const TEST_DATA_ONLY: &str = "The release candidate takes test data only: it sends nothing from this machine by itself.";

/// The key-store service: `learner-server` for the app, `learner-server-rc` for the candidate.
pub fn service(name: &str, candidate: bool) -> String {
    if candidate {
        format!("{name}-rc")
    } else {
        name.into()
    }
}

/// The app's folder: `$LEARNER_CONFIG_DIR`, else `own`. The candidate takes it only inside `own`.
pub fn folder(asked: Option<PathBuf>, own: PathBuf, candidate: bool) -> Result<PathBuf, String> {
    let dir = asked.unwrap_or_else(|| own.clone());
    if candidate {
        confine(&dir, &own)?;
    }
    Ok(dir)
}

/// Keeps the release candidate in a folder of its own, whatever `$LEARNER_CONFIG_DIR` or a
/// link say, so that it can never open the pairing or the files of the app the person uses.
fn confine(dir: &Path, own: &Path) -> Result<(), String> {
    // Its own folder by name: were it a link, following it would make the link's end its own.
    let own = match (own.parent(), own.file_name()) {
        (Some(parent), Some(name)) => real(parent)?.join(name),
        _ => own.to_path_buf(),
    };
    let place = real(dir)?;
    // A `..` is left only where the folder before it does not exist; it would lead out all the same.
    if !place.starts_with(&own) || place.components().any(|part| part == Component::ParentDir) {
        return Err(format!(
            "{} is outside {}. The release candidate only opens its own folder, so it did not start.",
            place.display(),
            own.display()
        ));
    }
    Ok(())
}

/// The path with every link followed, also when its last parts do not exist yet.
fn real(path: &Path) -> Result<PathBuf, String> {
    match path.canonicalize() {
        Ok(found) => Ok(found),
        Err(error) if error.kind() == ErrorKind::NotFound && !path.is_symlink() => match (path.parent(), path.file_name()) {
            (Some(parent), Some(name)) => Ok(real(parent)?.join(name)),
            _ => Ok(path.to_path_buf()),
        },
        Err(error) => Err(format!("Cannot follow {}: {error}. Learner did not start.", path.display())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_release_candidate_only_opens_its_own_folder_and_key_store_entry() {
        use std::os::unix::fs::symlink;
        let dir = tempfile::tempdir().unwrap();
        let (release, own) = (dir.path().join("Learner"), dir.path().join("Learner RC"));
        std::fs::create_dir_all(&release).unwrap();
        let opened = |asked: Option<PathBuf>| folder(asked, own.clone(), true);
        assert_eq!(opened(None), Ok(own.clone()));
        assert_eq!(opened(Some(own.join("test"))), Ok(own.join("test")));
        assert!(opened(Some(release.clone())).is_err());
        assert!(opened(Some(own.join("../Learner"))).is_err());
        // Links are followed first: a folder in its own, then the whole folder.
        std::fs::create_dir_all(&own).unwrap();
        symlink(&release, own.join("link")).unwrap();
        assert!(opened(Some(own.join("link"))).is_err());
        std::fs::remove_dir_all(&own).unwrap();
        symlink(&release, &own).unwrap();
        assert!(opened(None).is_err());
        // The app in daily use goes where it is told.
        assert_eq!(folder(Some(release.clone()), own.clone(), false), Ok(release));

        assert_eq!(service("learner-server", false), "learner-server");
        assert_eq!(service("learner-server", true), "learner-server-rc");
        assert_eq!(crate::platform::config_dir(true).parent(), crate::platform::config_dir(false).parent());
        assert_ne!(crate::platform::config_dir(true), crate::platform::config_dir(false));
    }
}
