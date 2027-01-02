#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
//! Starts the app. Nothing may read, clean or end anything in the folder of the library before the lock is taken.
use std::{env, path::PathBuf, process::ExitCode};

use avanevis::{lock, old_app};
use avanevis_core::profile::{self, System};

fn folder() -> Result<PathBuf, &'static str> {
    if let Some(folder) = profile::chosen_folder(env::args_os().skip(1)) {
        return std::path::absolute(folder).map_err(|_| "--user-data-dir names no folder.");
    }
    if cfg!(debug_assertions) {
        return Err("A debug build never opens the real library. Start it with --user-data-dir=<a test folder>.");
    }
    profile::default_folder(System::current(), |name| env::var_os(name)).ok_or("The folder for app data is not known.")
}

fn main() -> ExitCode {
    let folder = match folder() {
        Ok(folder) => folder,
        Err(problem) => {
            eprintln!("{problem}");
            return ExitCode::FAILURE;
        }
    };
    if lock::take(&folder) && !old_app::is_open(&folder) {
        avanevis_window::run();
    } else {
        avanevis_window::run_already_open();
    }
    ExitCode::SUCCESS
}
