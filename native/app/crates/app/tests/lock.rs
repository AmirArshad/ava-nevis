#![allow(clippy::expect_used, reason = "helpers of these tests")]
//! The lock between real processes: this app, and the code of the Electron app under Node.
use std::{
    env, fs,
    io::{BufRead as _, BufReader, Write as _},
    path::Path,
    process::{Child, ChildStdin, ChildStdout, Command, Stdio},
    thread,
    time::{Duration, Instant},
};

use avanevis::lock;

const FILE: &str = "app-open.lock";
const FOLDER: &str = "AVANEVIS_TEST_LOCK_FOLDER";
const ELECTRON_APP: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../../../tests/fixtures/app-lock/open-app.js"
);

/// A start of one of the two apps. It ends with this value.
struct Start {
    process: Child,
    lines: ChildStdin,
    answers: BufReader<ChildStdout>,
}

impl Start {
    fn new(command: &mut Command) -> Self {
        let mut process = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .expect("the other app starts");
        let lines = process.stdin.take().expect("its input");
        let answers = BufReader::new(process.stdout.take().expect("its output"));
        let mut start = Self {
            process,
            lines,
            answers,
        };
        start.wait_for(&["ready"]);
        start
    }

    fn rust(folder: &Path) -> Self {
        let program = env::current_exe().expect("this test");
        Self::new(
            Command::new(program)
                .args(["--exact", "one_start", "--nocapture"])
                .env(FOLDER, folder),
        )
    }

    fn electron(folder: &Path) -> Self {
        Self::new(
            Command::new("node")
                .arg("--expose-gc")
                .arg(ELECTRON_APP)
                .arg(folder)
                .arg("200"),
        )
    }

    fn wait_for(&mut self, words: &[&'static str]) -> &'static str {
        let mut line = String::new();
        while self.answers.read_line(&mut line).expect("an answer") > 0 {
            if let Some(word) = words.iter().find(|word| line.trim_end().ends_with(**word)) {
                return word;
            }
            line.clear();
        }
        "ended without a word"
    }

    fn take(&mut self) -> &'static str {
        writeln!(self.lines, "take").expect("it listens");
        self.wait_for(&["open", "refused"])
    }
}

impl Drop for Start {
    fn drop(&mut self) {
        let _ = self.process.kill();
        let _ = self.process.wait();
    }
}

/// Not a test of its own: `Start::rust` runs it in another process.
#[test]
fn one_start() {
    let Some(folder) = env::var_os(FOLDER) else { return };
    println!("ready");
    for _ in std::io::stdin().lines() {
        let open = lock::take_within(Path::new(&folder), Duration::from_millis(200));
        println!("{}", if open { "open" } else { "refused" });
    }
}

type Open = fn(&Path) -> Start;

#[test]
fn both_apps_refuse_each_other_in_either_order_and_a_killed_one_locks_nobody_out() {
    let (rust, electron): (Open, Open) = (Start::rust, Start::electron);
    thread::scope(|scope| {
        for (first, second) in [(rust, rust), (rust, electron), (electron, rust)] {
            scope.spawn(move || {
                let folder = tempfile::tempdir().expect("a folder");
                let folder = folder.path().join("Käse 中 فارسی & 100% %41 #1").join("avanevis");
                let mut open = first(&folder);
                assert_eq!(open.take(), "open", "a missing folder is made");
                assert_eq!(second(&folder).take(), "refused");
                drop(open);
                assert_eq!(second(&folder).take(), "open");
                let left: Vec<_> = fs::read_dir(&folder)
                    .expect("the folder")
                    .flatten()
                    .map(|e| e.file_name())
                    .collect();
                assert_eq!(left, [FILE], "nothing else stays");
                assert_eq!(fs::metadata(folder.join(FILE)).expect("the file").len(), 0);
            });
        }
    });
}

#[test]
fn of_six_starts_at_the_same_moment_exactly_one_opens() {
    let folder = tempfile::tempdir().expect("a folder");
    for round in 0..4 {
        let mut starts: Vec<_> = (0..6).map(|_| Start::rust(folder.path())).collect();
        let mut answers: Vec<_> = thread::scope(|scope| {
            let asked: Vec<_> = starts.iter_mut().map(|start| scope.spawn(|| start.take())).collect();
            asked
                .into_iter()
                .map(|answer| answer.join().expect("an answer"))
                .collect()
        });
        answers.sort_unstable();
        assert_eq!(
            answers,
            ["open", "refused", "refused", "refused", "refused", "refused"],
            "round {round}"
        );
    }
}

#[test]
fn a_start_waits_for_an_app_that_is_closing() {
    let folder = tempfile::tempdir().expect("a folder");
    let mut closing = Start::rust(folder.path());
    assert_eq!(closing.take(), "open");
    thread::scope(|scope| {
        let began = Instant::now();
        scope.spawn(move || {
            thread::sleep(Duration::from_millis(700));
            drop(closing);
        });
        assert!(lock::take(folder.path()));
        assert!(began.elapsed() >= Duration::from_millis(600), "it did wait");
    });
}

#[cfg(unix)]
#[test]
fn a_lock_that_cannot_be_made_does_not_stop_the_app() {
    use std::os::unix::fs::PermissionsExt as _;
    let folder = tempfile::tempdir().expect("a folder");
    fs::create_dir(folder.path().join(FILE)).expect("a folder in its place");
    assert!(lock::take(folder.path()));

    let folder = tempfile::tempdir().expect("a folder");
    let file = folder.path().join(FILE);
    fs::write(&file, "").expect("the file");
    fs::set_permissions(&file, fs::Permissions::from_mode(0o400)).expect("only to be read");
    assert!(lock::take(folder.path()));
    assert_eq!(
        Start::rust(folder.path()).take(),
        "open",
        "such a file locks nobody out"
    );
}

#[cfg(unix)]
#[test]
fn the_file_belongs_to_the_person_alone() {
    use std::os::unix::fs::PermissionsExt as _;
    let parent = tempfile::tempdir().expect("a folder");
    let folder = parent.path().join("avanevis");
    assert!(lock::take(&folder));
    let mode = |path: &Path| fs::metadata(path).expect("it is there").permissions().mode() & 0o777;
    assert_eq!((mode(&folder), mode(&folder.join(FILE))), (0o700, 0o600));
}
