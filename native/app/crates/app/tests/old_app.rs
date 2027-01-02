#![cfg(unix)]
#![allow(clippy::expect_used, reason = "tests")]
//! A version from before the common lock, as Chromium leaves its traces.
use std::os::unix::{fs::symlink, net::UnixListener};

use avanevis::old_app::is_open;

#[test]
fn only_an_app_that_still_listens_is_open() {
    let (library, temporary) = (
        tempfile::tempdir().expect("a folder"),
        tempfile::tempdir().expect("a folder"),
    );
    let socket = temporary.path().join("SingletonSocket");
    assert!(!is_open(library.path()), "a library that no app has opened");
    let app = UnixListener::bind(&socket).expect("a socket");
    symlink(&socket, library.path().join("SingletonSocket")).expect("a link");
    assert!(is_open(library.path()));
    drop(app);
    assert!(!is_open(library.path()), "after a crash the link and the socket stay");
}
