use gpui_kit::{Context, IntoElement, Render, Window, div, prelude::*};

use crate::{Idle, theme::Theme};

/// The frame that the screens of phase 2 go into.
pub struct MainWindow {
    idle: Idle,
}

impl MainWindow {
    #[expect(clippy::new_without_default, reason = "it is made once, when the window opens")]
    pub fn new() -> Self {
        Self {
            idle: Idle::new(|_window| {
                #[cfg(target_os = "macos")]
                crate::mac_layer::let_go_of_spare_copies(_window);
            }),
        }
    }
}

impl Render for MainWindow {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        div()
            .size_full()
            .bg(Theme::global(cx).colours.surface_0)
            .child(self.idle.watch())
    }
}
