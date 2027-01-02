//! Where the files of a person are: the folders that `v0.5` used. Never chosen anew, or the app would show an empty
//! library, and a return to `v0.5` would not find the recordings made since.
use std::{
    ffi::{OsStr, OsString},
    path::PathBuf,
};

const FOLDER: &str = "avanevis";
/// The switch of Electron, so that the test scripts of both apps start them alike.
const SWITCH: &str = "--user-data-dir";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum System {
    Mac,
    Windows,
    Linux,
}

impl System {
    pub const fn current() -> Self {
        if cfg!(target_os = "macos") {
            Self::Mac
        } else if cfg!(windows) {
            Self::Windows
        } else {
            Self::Linux
        }
    }
}

/// One folder on macOS and Linux, and wherever the command line names one.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Folders {
    /// Has the lock of the library, the copy of the settings of `v0.5`, the look, and the files of Electron itself.
    pub profile: PathBuf,
    /// Has everything else: recordings, search, Chat, models.
    pub data: PathBuf,
}

impl Folders {
    pub fn one(folder: PathBuf) -> Self {
        Self {
            data: folder.clone(),
            profile: folder,
        }
    }
}

/// The folders for a start without the switch. None when the system does not say where the person's files are.
pub fn default_folders(system: System, env: impl Fn(&str) -> Option<OsString>) -> Option<Folders> {
    let env = |name| env(name).filter(|value| !value.is_empty()).map(PathBuf::from);
    let parent = match system {
        System::Mac => env("HOME")?.join("Library/Application Support"),
        System::Windows => env("APPDATA")?,
        System::Linux => match env("XDG_CONFIG_HOME") {
            Some(folder) => folder,
            None => env("HOME")?.join(".config"),
        },
    };
    let mut folders = Folders::one(parent.join(FOLDER));
    if system == System::Windows {
        // `src/main.js` moves `cache` into the profile when Electron is ready. On Windows that also moves the folder
        // that `userData` is made from, so v0.5 has the library in here, although nobody meant it to.
        folders.data = folders.profile.join("Cache").join(FOLDER);
    }
    Some(folders)
}

/// The folder that the command line names, as `--user-data-dir=<folder>` or `--user-data-dir <folder>`.
pub fn chosen_folder(args: impl IntoIterator<Item = OsString>) -> Option<PathBuf> {
    let mut args = args.into_iter();
    let folder = loop {
        let arg = args.next()?;
        if arg == OsStr::new(SWITCH) {
            break args.next()?;
        }
        if let Some(folder) = arg.to_str().and_then(|arg| arg.strip_prefix(SWITCH)?.strip_prefix('=')) {
            break folder.into();
        }
    };
    (!folder.is_empty()).then(|| folder.into())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn folders(system: System, set: &[(&str, &str)]) -> Option<Folders> {
        default_folders(system, |name| {
            set.iter().find(|(key, _)| *key == name).map(|(_, value)| value.into())
        })
    }

    #[test]
    fn are_the_folders_of_the_electron_app() {
        let one = |folder: &str| Some(Folders::one(folder.into()));
        let home = ("HOME", "/home/a");
        assert_eq!(
            folders(System::Mac, &[home]),
            one("/home/a/Library/Application Support/avanevis")
        );
        assert_eq!(
            folders(System::Windows, &[("APPDATA", "/r")]),
            Some(Folders {
                profile: "/r/avanevis".into(),
                data: "/r/avanevis/Cache/avanevis".into(),
            })
        );
        assert_eq!(folders(System::Linux, &[home]), one("/home/a/.config/avanevis"));
        assert_eq!(
            folders(System::Linux, &[home, ("XDG_CONFIG_HOME", "/c")]),
            one("/c/avanevis")
        );
        assert_eq!(
            folders(System::Linux, &[home, ("XDG_CONFIG_HOME", "")]),
            one("/home/a/.config/avanevis")
        );
        assert_eq!(folders(System::Mac, &[]), None);
    }

    #[test]
    fn the_command_line_can_name_another_folder() {
        let chosen = |args: &[&str]| chosen_folder(args.iter().map(OsString::from));
        assert_eq!(chosen(&["app", "--user-data-dir=/a b"]), Some("/a b".into()));
        assert_eq!(chosen(&["app", "--user-data-dir", "/a"]), Some("/a".into()));
        for none in [
            &["app"][..],
            &["--user-data-dir"],
            &["--user-data-dir="],
            &["--user-data-dirs=/a"],
        ] {
            assert_eq!(chosen(none), None, "{none:?}");
        }
    }
}
