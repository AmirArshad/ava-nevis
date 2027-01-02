//! Where the parts of the app are that are no Rust yet. `build/package-app.js` puts them there.
use std::{
    ffi::OsString,
    path::{Path, PathBuf},
};

#[derive(Debug, PartialEq, Eq)]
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

/// A released app has them beside it, and nothing else is tried instead.
#[cfg(not(debug_assertions))]
pub fn find() -> Result<Files, &'static str> {
    // A link to the program, as Linux packages make one, stands in another folder.
    let program = std::env::current_exe().and_then(std::fs::canonicalize);
    beside(&program.map_err(|_| "AvaNevis does not find its own folder.")?)
}

/// The parts of the package that this program lies in.
pub fn beside(program: &Path) -> Result<Files, &'static str> {
    let folder = program.parent().ok_or("AvaNevis does not find its own folder.")?;
    let resources = if cfg!(target_os = "macos") {
        folder.with_file_name("Resources")
    } else {
        folder.join("resources")
    };
    let node = resources
        .join("node")
        .join(if cfg!(windows) { "node.exe" } else { "node" });
    let helper = resources.join("app/src/helper/start.js");
    if !node.is_file() || !helper.is_file() {
        return Err("Parts of AvaNevis are missing. Install it again. Your recordings stay.");
    }
    Ok(Files {
        node: node.into(),
        helper,
        resources,
        is_packaged: true,
    })
}
