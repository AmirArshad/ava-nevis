use gpui_kit::{Context, IntoElement, Render, Window, component::ActiveTheme as _, div, prelude::*};

/// The frame that the screens of phase 2 go into.
pub struct MainWindow;

impl Render for MainWindow {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        div().size_full().bg(cx.theme().background)
    }
}
