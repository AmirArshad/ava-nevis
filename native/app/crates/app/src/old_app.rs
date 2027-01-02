//! Versions of the Electron app before `v0.5.7` do not know the lock of the library. They are found by the lock that
//! Chromium keeps in the same folder. A version from `v0.5.7` on is found here too, but the other lock stops it first.
use std::path::Path;

/// Chromium listens on a socket in a temporary folder and keeps a link to it. After a crash the link stays and nobody
/// listens, so only an answer counts.
#[cfg(unix)]
pub fn is_open(folder: &Path) -> bool {
    std::fs::read_link(folder.join("SingletonSocket"))
        .is_ok_and(|socket| std::os::unix::net::UnixStream::connect(socket).is_ok())
}

/// Chromium keeps this file open and lets nobody else write it. Windows deletes it when the app ends.
// Known from Chromium's source and not yet tried on Windows.
#[cfg(windows)]
pub fn is_open(folder: &Path) -> bool {
    const SHARING_VIOLATION: i32 = 32;
    std::fs::OpenOptions::new()
        .write(true)
        .open(folder.join("lockfile"))
        .is_err_and(|error| error.raw_os_error() == Some(SHARING_VIOLATION))
}
