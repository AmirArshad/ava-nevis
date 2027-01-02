//! The check for leaks checks nothing when GPUI is built without it, and then it passes. This shows that it is on.
use std::panic::{AssertUnwindSafe, catch_unwind};

use gpui_kit::{AppContext as _, TestAppContext};

#[gpui_kit::test]
fn a_leak_made_on_purpose_is_found(cx: &mut TestAppContext) {
    let before = cx.update(|cx| cx.leak_detector_snapshot());
    let leaked = cx.new(|_| "kept by mistake");
    let check = |cx: &mut TestAppContext| {
        catch_unwind(AssertUnwindSafe(|| cx.update(|cx| cx.assert_no_new_leaks(&before)))).is_ok()
    };
    assert!(!check(cx), "GPUI is built without `leak-detection`");
    drop(leaked);
    assert!(check(cx), "an entity that was let go is no leak");
}
