#![allow(clippy::expect_used, reason = "tests")]
//! Where an installed app looks for its parts.
use std::fs;

use avanevis::files::beside;

#[test]
fn an_installed_app_takes_the_parts_beside_it_and_says_when_one_is_missing() {
    let root = tempfile::tempdir().expect("a folder");
    let (program, resources) = if cfg!(target_os = "macos") {
        (
            "AvaNevis.app/Contents/MacOS/AvaNevis",
            "AvaNevis.app/Contents/Resources",
        )
    } else {
        ("AvaNevis/avanevis", "AvaNevis/resources")
    };
    let (program, resources) = (root.path().join(program), root.path().join(resources));
    let node = resources.join(if cfg!(windows) { "node/node.exe" } else { "node/node" });
    let helper = resources.join("app/src/helper/start.js");
    for part in [&node, &helper] {
        assert!(
            beside(&program)
                .expect_err("a part is missing")
                .contains("Install it again")
        );
        fs::create_dir_all(part.parent().expect("a folder")).expect("a folder");
        fs::write(part, "").expect("a file");
    }
    let files = beside(&program).expect("all parts");
    assert_eq!(
        (files.helper, files.resources, files.is_packaged),
        (helper, resources, true)
    );
    assert_eq!(std::path::Path::new(&files.node), node);
}
