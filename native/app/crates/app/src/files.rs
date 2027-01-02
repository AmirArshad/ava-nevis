//! Where the parts of the app are that are no Rust yet.
#[cfg(debug_assertions)]
use std::path::Path;
use std::{ffi::OsString, path::PathBuf};

pub struct Files {
    pub node: OsString,
    /// `src/helper/start.js`.
    pub helper: PathBuf,
    pub resources: PathBuf,
    pub is_packaged: bool,
}

/// A debug build runs from the repository that it was built in.
#[cfg(debug_assertions)]
pub fn find() -> Result<Files, &'static str> {
    let repository = Path::new(env!("CARGO_MANIFEST_DIR"))
        .ancestors()
        .nth(4)
        .ok_or("The repository of this debug build is gone.")?;
    Ok(Files {
        node: std::env::var_os("AVANEVIS_NODE").unwrap_or_else(|| "node".into()),
        helper: repository.join("src/helper/start.js"),
        resources: repository.join("build/resources"),
        is_packaged: false,
    })
}

/// The package puts them beside the program. It is not made yet (task 1.6), and nothing else is tried instead.
#[cfg(not(debug_assertions))]
pub fn find() -> Result<Files, &'static str> {
    Err("This build comes without the parts that it needs.")
}
