//! Where the library and the settings of a person are: the `userData` folder that Electron chose for `v0.5`.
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

/// The folder for a start without the switch. None when the system does not say where the person's files are.
pub fn default_folder(system: System, env: impl Fn(&str) -> Option<OsString>) -> Option<PathBuf> {
    let env = |name| env(name).filter(|value| !value.is_empty()).map(PathBuf::from);
    let parent = match system {
        System::Mac => env("HOME")?.join("Library/Application Support"),
        System::Windows => env("APPDATA")?,
        System::Linux => match env("XDG_CONFIG_HOME") {
            Some(folder) => folder,
            None => env("HOME")?.join(".config"),
        },
    };
    Some(parent.join(FOLDER))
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

    fn folder(system: System, set: &[(&str, &str)]) -> Option<PathBuf> {
        default_folder(system, |name| {
            set.iter().find(|(key, _)| *key == name).map(|(_, value)| value.into())
        })
    }

    #[test]
    fn is_the_folder_of_the_electron_app() {
        let home = ("HOME", "/home/a");
        assert_eq!(
            folder(System::Mac, &[home]),
            Some("/home/a/Library/Application Support/avanevis".into())
        );
        assert_eq!(
            folder(System::Windows, &[("APPDATA", "/r")]),
            Some("/r/avanevis".into())
        );
        assert_eq!(folder(System::Linux, &[home]), Some("/home/a/.config/avanevis".into()));
        assert_eq!(
            folder(System::Linux, &[home, ("XDG_CONFIG_HOME", "/c")]),
            Some("/c/avanevis".into())
        );
        assert_eq!(
            folder(System::Linux, &[home, ("XDG_CONFIG_HOME", "")]),
            Some("/home/a/.config/avanevis".into())
        );
        assert_eq!(folder(System::Mac, &[]), None);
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
