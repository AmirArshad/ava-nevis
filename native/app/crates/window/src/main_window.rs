use gpui_kit::{
    Context, Entity, FontWeight, IntoElement, Render, Role, SharedString, Subscription, TestSupportExt as _, Window,
    component::button::{Button, ButtonVariants as _},
    div,
    prelude::*,
};

use crate::{Host, Idle, theme::Theme};

/// The frame that the screens of phase 2 go into.
pub struct MainWindow {
    host: Entity<Host>,
    idle: Idle,
    _host_changes: Subscription,
}

impl MainWindow {
    pub fn new(host: Entity<Host>, cx: &mut Context<Self>) -> Self {
        Self {
            _host_changes: cx.observe(&host, |_, _, cx| cx.notify()),
            host,
            idle: Idle::new(|_window| {
                #[cfg(target_os = "macos")]
                crate::mac_layer::let_go_of_spare_copies(_window);
            }),
        }
    }

    /// Takes the place of the screens: without the other side none of them works.
    fn stopped(&self, problem: SharedString, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        div()
            .size_full()
            .p_6()
            .flex()
            .flex_col()
            .items_center()
            .justify_center()
            .gap_2()
            .child(div().font_weight(FontWeight::SEMIBOLD).child("AvaNevis cannot go on"))
            .child(
                div()
                    .id("problem")
                    .role(Role::Alert)
                    .aria_label(problem.clone())
                    .test_support()
                    .child(problem),
            )
            .child("Start it again. If you were recording, it looks for the audio that was saved so far.")
            .child(
                Button::new("start-again")
                    .primary()
                    .label("Start again")
                    .on_click(cx.listener(|this, _, _, cx| this.host.update(cx, |host, cx| host.start_again(cx)))),
            )
    }
}

impl Render for MainWindow {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let problem = self.host.read(cx).problem().cloned();
        let colours = &Theme::global(cx).colours;
        div()
            .size_full()
            .bg(colours.surface_0)
            .text_color(colours.text_primary)
            .child(self.idle.watch())
            .children(problem.map(|problem| self.stopped(problem, cx)))
    }
}
