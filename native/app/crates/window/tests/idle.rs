#![allow(clippy::expect_used, reason = "a helper of these tests")]
//! What the window lets go of when nothing moves, and that it stops moving by itself.
use std::{cell::Cell, rc::Rc, time::Duration};

use avanevis_window::{
    Idle, QUIET,
    theme::{Look, Theme},
};
use gpui_kit::{
    AnyWindowHandle, AppContext as _, Context, Entity, IntoElement, Render, TestAppContext, Window, WindowOptions,
    component::input::{Input, InputState},
    div,
    prelude::*,
    test::TestWindowExt as _,
};

struct Page {
    idle: Idle,
    field: Entity<InputState>,
    frames: Rc<Cell<u32>>,
}

impl Render for Page {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        self.frames.set(self.frames.get() + 1);
        div()
            .size_full()
            .child(self.idle.watch())
            .child(Input::new(&self.field))
    }
}

struct Counts {
    window: AnyWindowHandle,
    page: Entity<Page>,
    let_go: Rc<Cell<u32>>,
    frames: Rc<Cell<u32>>,
}

async fn open(cx: &mut TestAppContext) -> Counts {
    cx.update(|cx| {
        avanevis_window::prepare(cx);
        // A change of the look must not bring back what the Kit does by itself.
        Theme::show(Look::default(), cx);
    });
    let (let_go, frames) = (Rc::new(Cell::new(0)), Rc::new(Cell::new(0)));
    let (count, drawn) = (let_go.clone(), frames.clone());
    let (window, page) = cx
        .update(|cx| {
            gpui_kit::open_window(WindowOptions::default(), cx, |window, cx| {
                let field = cx.new(|cx| InputState::new(window, cx));
                cx.new(|_| Page {
                    idle: Idle::new(move |_| count.set(count.get() + 1)),
                    field,
                    frames: drawn,
                })
            })
        })
        .await
        .expect("a window without a screen");
    Counts {
        window,
        page,
        let_go,
        frames,
    }
}

fn draw(counts: &Counts, cx: &mut TestAppContext) {
    counts.page.update(cx, |_, cx| cx.notify());
    cx.update_window(counts.window, |_, window, cx| window.render_frame(cx))
        .expect("the window is open");
    cx.run_until_parked();
}

fn pass(time: Duration, cx: &mut TestAppContext) {
    cx.executor().advance_clock(time);
    cx.run_until_parked();
}

#[gpui_kit::test]
async fn lets_go_once_after_each_spell_of_drawing(cx: &mut TestAppContext) {
    let counts = open(cx).await;
    let little = Duration::from_millis(100);
    for _ in 0..10 {
        draw(&counts, cx);
        pass(QUIET - little, cx);
    }
    assert_eq!(counts.let_go.get(), 0, "it let go between two frames");
    pass(little, cx);
    assert_eq!(counts.let_go.get(), 1, "it waits from the last frame on");
    pass(QUIET * 20, cx);
    assert_eq!(counts.let_go.get(), 1, "nothing happened since");
    draw(&counts, cx);
    pass(QUIET * 2, cx);
    assert_eq!(counts.let_go.get(), 2);
}

#[gpui_kit::test]
async fn a_window_that_is_closed_while_it_waits_does_no_harm(cx: &mut TestAppContext) {
    let counts = open(cx).await;
    draw(&counts, cx);
    cx.update_window(counts.window, |_, window, _| window.remove_window())
        .expect("the window is open");
    pass(QUIET * 2, cx);
    assert_eq!(counts.let_go.get(), 0);
}

#[gpui_kit::test]
async fn a_field_with_the_focus_stops_blinking_and_then_nothing_is_drawn(cx: &mut TestAppContext) {
    let counts = open(cx).await;
    cx.update_window(counts.window, |_, window, cx| {
        let field = counts.page.read(cx).field.clone();
        field.update(cx, |field, cx| field.focus(window, cx));
        window.render_frame(cx);
    })
    .expect("the window is open");
    let mut seen = |time| {
        let before = counts.frames.get();
        for _ in 0..time {
            pass(Duration::from_secs(1), cx);
        }
        counts.frames.get() - before
    };
    assert!(seen(5) > 0, "the caret blinks at first");
    seen(10);
    assert_eq!(seen(30), 0, "the caret still blinks");
}
