#![allow(clippy::expect_used, reason = "a helper of these tests")]
use std::{cell::Cell, rc::Rc};

use avanevis_window::{AlreadyOpen, Understood};
use gpui_kit::{AnyWindowHandle, AppContext as _, TestAppContext, WindowOptions, test::TestWindowExt as _};

/// The window of the message, and how often the person has answered it.
async fn open(cx: &mut TestAppContext) -> (AnyWindowHandle, Rc<Cell<u32>>) {
    let (window, message) = cx
        .update(|cx| {
            gpui_kit::open_window(WindowOptions::default(), cx, |window, cx| {
                cx.new(|cx| AlreadyOpen::new(window, cx))
            })
        })
        .await
        .expect("a window without a screen");
    let answers = Rc::new(Cell::new(0));
    let count = answers.clone();
    cx.update(|cx| {
        cx.subscribe(&message, move |_, _: &Understood, _| count.set(count.get() + 1))
            .detach();
    });
    (window, answers)
}

#[gpui_kit::test]
async fn a_click_and_the_usual_keys_answer_the_message(cx: &mut TestAppContext) {
    cx.update(gpui_kit::init);
    let (window, answers) = open(cx).await;
    let mut act = |act: &dyn Fn(&mut gpui_kit::Window, &mut gpui_kit::App)| {
        cx.update_window(window, |_, window, cx| {
            window.render_frame(cx);
            act(window, cx);
        })
        .expect("the window is open");
        cx.run_until_parked();
        answers.get()
    };
    assert_eq!(act(&|window, cx| window.press("a", cx)), 0);
    assert_eq!(act(&|window, cx| window.press("enter", cx)), 1);
    assert_eq!(act(&|window, cx| window.press("escape", cx)), 2);
    assert_eq!(act(&|window, cx| window.click("ok", cx)), 3);
}

#[gpui_kit::test]
async fn a_closed_message_leaves_nothing_behind(cx: &mut TestAppContext) {
    cx.update(gpui_kit::init);
    let before = cx.update(|cx| cx.leak_detector_snapshot());
    let (window, _) = open(cx).await;
    cx.update_window(window, |_, window, cx| {
        window.render_frame(cx);
        window.remove_window();
    })
    .expect("the window is open");
    cx.run_until_parked();
    cx.update(|cx| cx.assert_no_new_leaks(&before));
}
