#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
//! Starts the app. The helper takes the lock of the library before it reads, cleans or ends anything in its folder.
use std::{
    env,
    path::{Path, PathBuf},
    process::ExitCode,
    rc::Rc,
};

use avanevis::{
    files,
    helper::{Helper, Program},
    old_app,
};
use avanevis_core::{
    line::Start,
    profile::{self, System},
};

fn folder() -> Result<PathBuf, &'static str> {
    if let Some(folder) = profile::chosen_folder(env::args_os().skip(1)) {
        return std::path::absolute(folder).map_err(|_| "--user-data-dir names no folder.");
    }
    if cfg!(debug_assertions) {
        return Err("A debug build never opens the real library. Start it with --user-data-dir=<a test folder>.");
    }
    profile::default_folder(System::current(), |name| env::var_os(name)).ok_or("The folder for app data is not known.")
}

fn program(folder: &Path) -> Result<Program, &'static str> {
    let files = files::find()?;
    let text = |path: &Path| path.to_str().map(String::from);
    Ok(Program {
        command: files.node,
        args: vec![files.helper.into()],
        start: Start {
            user_data: text(folder).ok_or("The name of the folder for app data cannot be read.")?,
            resources: text(&files.resources).ok_or("The name of the folder of AvaNevis cannot be read.")?,
            is_packaged: files.is_packaged,
            version: env!("CARGO_PKG_VERSION").into(),
            languages: sys_locale::get_locales().collect(),
        },
    })
}

fn main() -> ExitCode {
    let folder = match folder() {
        Ok(folder) => folder,
        Err(problem) => {
            eprintln!("{problem}");
            return ExitCode::FAILURE;
        }
    };
    if old_app::is_open(&folder) {
        avanevis_window::run_already_open();
        return ExitCode::SUCCESS;
    }
    match program(&folder) {
        Ok(program) => {
            let (helper, heard) = Helper::start(program);
            avanevis_window::run(Rc::new(helper), heard);
            ExitCode::SUCCESS
        }
        Err(problem) => {
            eprintln!("{problem}");
            avanevis_window::run_not_started(problem);
            ExitCode::FAILURE
        }
    }
}
