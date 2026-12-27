//! The app's files under `$LEARNER_CONFIG_DIR` (default `~/Library/Application
//! Support/Learner` on macOS, `$XDG_CONFIG_HOME/learner` on Linux; `Learner RC` and
//! `learner-rc` for the release candidate). Every write is atomic
//! (temp file, fsync, rename) and mode 600, so a kill at any instant leaves either the old
//! or the new file, never half of one.

use serde::{de::DeserializeOwned, Serialize};
use std::fs;
use std::io::Write;
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};

#[derive(Clone, Debug)]
pub struct Store {
    pub dir: PathBuf,
}

impl Store {
    /// The release candidate refuses a folder outside its own (channel.rs).
    pub fn from_env() -> Result<Store, String> {
        let candidate = crate::channel::is_candidate();
        let asked = std::env::var_os("LEARNER_CONFIG_DIR").map(PathBuf::from);
        crate::channel::folder(asked, crate::platform::config_dir(candidate), candidate).map(Store::at)
    }

    pub fn at(dir: PathBuf) -> Store {
        let _ = fs::create_dir_all(&dir);
        let _ = fs::set_permissions(&dir, fs::Permissions::from_mode(0o700));
        Store { dir }
    }

    pub fn path(&self, name: &str) -> PathBuf {
        self.dir.join(name)
    }

    /// The file's value, or None when it is missing. A file that does not parse is kept
    /// aside (`<name>.corrupt`) and read as missing, so one bad write never wedges the app.
    pub fn read<T: DeserializeOwned>(&self, name: &str) -> Option<T> {
        let path = self.path(name);
        let bytes = fs::read(&path).ok()?;
        match serde_json::from_slice(&bytes) {
            Ok(v) => Some(v),
            Err(e) => {
                eprintln!("store: {name} is not readable ({e}); kept as {name}.corrupt");
                let _ = fs::rename(&path, self.path(&format!("{name}.corrupt")));
                None
            }
        }
    }

    pub fn write<T: Serialize>(&self, name: &str, value: &T) -> std::io::Result<()> {
        write_atomic(&self.path(name), &serde_json::to_vec_pretty(value)?)
    }

    pub fn remove(&self, name: &str) {
        let _ = fs::remove_file(self.path(name));
    }
}

pub fn write_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let tmp = path.with_extension(format!("tmp-{}", std::process::id()));
    let mut f = fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(&tmp)?;
    f.write_all(bytes)?;
    f.sync_all()?;
    fs::rename(&tmp, path)?;
    if let Some(dir) = path.parent() {
        if let Ok(d) = fs::File::open(dir) {
            let _ = d.sync_all();
        }
    }
    Ok(())
}

pub fn home() -> PathBuf {
    std::env::var_os("HOME").map(PathBuf::from).unwrap_or_else(|| PathBuf::from("/"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn writes_are_private_and_a_corrupt_file_reads_as_missing() {
        let dir = tempfile::tempdir().unwrap();
        let s = Store::at(dir.path().join("learner"));
        s.write("a.json", &vec![1, 2]).unwrap();
        assert_eq!(s.read::<Vec<i32>>("a.json"), Some(vec![1, 2]));
        let mode = fs::metadata(s.path("a.json")).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
        fs::write(s.path("a.json"), b"{half").unwrap();
        assert_eq!(s.read::<Vec<i32>>("a.json"), None);
        assert!(s.path("a.json.corrupt").exists());
    }
}
