//! One AvaNevis for each library, also beside the Electron app. The rule is in
//! `docs/development/contracts/meeting-persistence.md`, "One app for each library"; the numbers below are its points.
use std::{
    fs::{self, OpenOptions},
    io::ErrorKind,
    mem,
    path::Path,
    time::Duration,
};

use rusqlite::{Connection, ErrorCode, OpenFlags};
use uuid::Uuid;

const FILE: &str = "app-open.lock";
/// How long a start waits for an app that is closing, for example after an update.
const WAIT: Duration = Duration::from_millis(3000);
/// For a file that nobody else knows.
const PROBE_WAIT: Duration = Duration::from_millis(200);

#[derive(Debug)]
enum Problem {
    Busy,
    /// What went wrong, without the path.
    Other(String),
}

impl From<rusqlite::Error> for Problem {
    fn from(error: rusqlite::Error) -> Self {
        match error.sqlite_error() {
            Some(cause) if cause.code == ErrorCode::DatabaseBusy => Self::Busy,
            Some(cause) => Self::Other(format!("SQLite {}", cause.extended_code)),
            None => Self::Other("SQLite".into()),
        }
    }
}

impl From<std::io::Error> for Problem {
    fn from(error: std::io::Error) -> Self {
        Self::Other(error.kind().to_string())
    }
}

/// False only when another program has this library open. Any other problem starts the app without the lock, because
/// that must never stop the only app. The lock is held until the process ends.
pub fn take(folder: &Path) -> bool {
    take_within(folder, WAIT)
}

/// `take` with another wait, for the tests.
pub fn take_within(folder: &Path, wait: Duration) -> bool {
    let problem = match lock_library(folder, wait) {
        Ok(lock) => {
            // Point 5: closing it, or any other handle of the file, would give the lock away.
            mem::forget(lock);
            return true;
        }
        Err(Problem::Busy) if !is_fresh_file_busy(folder) => return false,
        Err(Problem::Busy) => "no locks on this disk".into(),
        Err(Problem::Other(what)) => what,
    };
    eprintln!("The lock of the library could not be made, so AvaNevis starts without it: {problem}");
    true
}

/// Points 1 to 4.
fn lock_library(folder: &Path, wait: Duration) -> Result<Connection, Problem> {
    make_folder(folder)?;
    let file = folder.join(FILE);
    match make_empty(&file) {
        Err(error) if error.kind() != ErrorKind::AlreadyExists => Err(error.into()),
        _ => lock_file(&file, wait),
    }
}

/// Point 6: SQLite says "busy" too when the disk has no locks to give, and nobody else can hold a file with a new name.
fn is_fresh_file_busy(folder: &Path) -> bool {
    let probe = folder.join(format!("{FILE}.probe-{}", Uuid::new_v4()));
    let busy = make_empty(&probe).is_ok() && matches!(lock_file(&probe, PROBE_WAIT), Err(Problem::Busy));
    // An empty file that stays harms nobody, and must not change the answer.
    let _ = fs::remove_file(&probe);
    busy
}

fn lock_file(file: &Path, wait: Duration) -> Result<Connection, Problem> {
    let lock = open(file)?;
    lock.busy_timeout(wait)?;
    // Point 3: a file that can only be read opens without an error, and locks nobody out.
    if lock.is_readonly("main")? {
        return Err(Problem::Other("the file cannot be written".into()));
    }
    // Nothing is ever written, so no journal file has to lie beside the lock.
    lock.pragma_update(None, "journal_mode", "MEMORY")?;
    lock.execute_batch("BEGIN EXCLUSIVE")?;
    Ok(lock)
}

/// Point 2. On a disk without locks the default way of macOS makes a folder beside the file, which a crash leaves there.
#[cfg(target_os = "macos")]
fn open(file: &Path) -> rusqlite::Result<Connection> {
    use std::{fmt::Write as _, os::unix::ffi::OsStrExt as _};
    let mut uri = String::from("file://");
    for byte in file.as_os_str().as_bytes() {
        if byte.is_ascii_alphanumeric() || b"-._~/".contains(byte) {
            uri.push(char::from(*byte));
        } else {
            let _ = write!(uri, "%{byte:02X}");
        }
    }
    uri.push_str("?vfs=unix-posix");
    Connection::open_with_flags(uri, OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_URI)
}

#[cfg(not(target_os = "macos"))]
fn open(file: &Path) -> rusqlite::Result<Connection> {
    Connection::open_with_flags(file, OpenFlags::SQLITE_OPEN_READ_WRITE)
}

fn make_folder(folder: &Path) -> std::io::Result<()> {
    let mut maker = fs::DirBuilder::new();
    maker.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut maker, 0o700);
    maker.create(folder)
}

fn make_empty(file: &Path) -> std::io::Result<()> {
    let mut maker = OpenOptions::new();
    maker.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut maker, 0o600);
    maker.open(file).map(drop)
}
