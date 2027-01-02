#![allow(clippy::expect_used, clippy::panic, dead_code, reason = "helpers of the tests")]
//! Starts the real helper on a new profile, or a made-up one that is a few lines of JavaScript.
use std::{
    env, fs,
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

use avanevis::{
    files,
    helper::{Helper, Program},
};
use avanevis_core::{
    backend::{Heard, Tell},
    heard::{HeardReceiver, TryRecvError},
    line::Start,
};
use tempfile::TempDir;

pub fn repository() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .ancestors()
        .nth(4)
        .expect("the repository")
        .into()
}

/// Set to the program in a finished package, it makes the tests use the Node, Python, FFmpeg and code of that package.
const PACKAGE: &str = "AVANEVIS_PACKAGE";

pub fn program(user_data: &Path) -> Program {
    let files = match std::env::var_os(PACKAGE) {
        Some(program) => files::beside(Path::new(&program)).expect("a whole package"),
        None => files::find().expect("the files of a debug build"),
    };
    let python = repository().join("tests/fixtures/helper/with-python.js");
    Program {
        command: files.node,
        args: vec!["-r".into(), python.into(), files.helper.into()],
        start: Start {
            user_data: user_data.to_str().expect("a plain name").into(),
            data_folder: user_data.to_str().expect("a plain name").into(),
            resources: files.resources.to_str().expect("a plain name").into(),
            is_packaged: files.is_packaged,
            version: "0.6.0".into(),
            languages: vec!["en".into()],
        },
    }
}

/// `script` has `lines`, a function that is called with every message of the window, and `send`.
pub fn made_up(script: &str) -> Program {
    let script = format!(
        "const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n');
         const lines = (take) => require('node:readline').createInterface({{ input: process.stdin }})
           .on('line', (line) => take(JSON.parse(line)));
         {script}"
    );
    Program {
        args: vec!["-e".into(), script.into()],
        ..program(Path::new("/nowhere"))
    }
}

/// A helper, what it says, and its profile. The fields are dropped in this order.
pub struct Running {
    pub helper: Helper,
    pub heard: HeardReceiver,
    folder: TempDir,
}

impl Running {
    pub fn new(prepare: impl FnOnce(&Path)) -> Self {
        Self::with(|profile| {
            prepare(profile);
            program(profile)
        })
    }

    pub fn with(program: impl FnOnce(&Path) -> Program) -> Self {
        let folder = tempfile::tempdir().expect("a folder");
        let (helper, heard) = Helper::start(program(folder.path()));
        Self { helper, heard, folder }
    }

    pub fn profile(&self) -> &Path {
        self.folder.path()
    }

    /// The line to the helper ends. What it still says is heard until it is gone.
    pub fn lose_window(&mut self) {
        let (other, _) = Helper::start(made_up(""));
        drop(std::mem::replace(&mut self.helper, other));
    }

    /// A new window on the same library.
    pub fn open_again(&mut self) {
        (self.helper, self.heard) = Helper::start(program(self.folder.path()));
        self.wait_for_start();
    }

    pub fn wait_for_start(&mut self) {
        let started = wait_for(&mut self.heard, |what| {
            matches!(what, Heard::Tell(Tell::Started {}) | Heard::Gone { .. })
        });
        assert_eq!(started, Heard::Tell(Tell::Started {}));
    }
}

impl Drop for Running {
    /// Windows deletes no folder that a running helper still uses.
    fn drop(&mut self) {
        self.lose_window();
        let end = Instant::now() + Duration::from_secs(20);
        while Instant::now() < end {
            match self.heard.try_recv() {
                Ok(Heard::Gone { .. }) | Err(TryRecvError::Closed) => return,
                Ok(_) => {}
                Err(_) => std::thread::sleep(Duration::from_millis(10)),
            }
        }
    }
}

pub fn wait_for(heard: &mut HeardReceiver, is_it: impl Fn(&Heard) -> bool) -> Heard {
    let end = Instant::now() + Duration::from_secs(60);
    loop {
        match heard.try_recv() {
            Ok(what) if is_it(&what) => return what,
            Ok(_) => {}
            Err(TryRecvError::Closed) => panic!("it says no more"),
            Err(_) => {
                assert!(Instant::now() < end, "it did not say that in a minute");
                std::thread::sleep(Duration::from_millis(5));
            }
        }
    }
}

pub fn copy_recording(name: &str, profile: &Path) {
    let recordings = profile.join("recordings");
    fs::create_dir_all(&recordings).expect("a folder");
    fs::copy(repository().join("tests/fixtures").join(name), recordings.join(name)).expect("a copy");
}
