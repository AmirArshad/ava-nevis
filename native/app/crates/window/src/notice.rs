use gpui_kit::{
    Context, EventEmitter, FocusHandle, FontWeight, IntoElement, Render, SharedString, Window, actions,
    component::{
        ActiveTheme as _,
        button::{Button, ButtonVariants as _},
    },
    div,
    prelude::*,
};

actions!(notice, [Understand]);

/// The person has read the message.
pub struct Understood;

/// Why the app does not start. It is all that such a start shows.
pub struct Notice {
    title: SharedString,
    text: SharedString,
    focus: FocusHandle,
}

impl EventEmitter<Understood> for Notice {}

impl Notice {
    pub fn new(
        title: impl Into<SharedString>,
        text: impl Into<SharedString>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        cx.bind_keys(["enter", "escape"].map(|key| gpui_kit::KeyBinding::new(key, Understand, Some("Notice"))));
        let focus = cx.focus_handle();
        focus.focus(window, cx);
        Self {
            title: title.into(),
            text: text.into(),
            focus,
        }
    }

    /// Another AvaNevis has the library. The words are those of `src/main/app-lock.js`.
    pub fn already_open(window: &mut Window, cx: &mut Context<Self>) -> Self {
        Self::new(
            "AvaNevis is already open",
            "To use this version, quit the one that’s open first.",
            window,
            cx,
        )
    }
}

impl Render for Notice {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        div()
            .key_context("Notice")
            .track_focus(&self.focus)
            .on_action(cx.listener(|_, _: &Understand, _, cx| cx.emit(Understood)))
            .size_full()
            .p_6()
            .flex()
            .flex_col()
            .gap_2()
            .bg(cx.theme().background)
            .text_color(cx.theme().foreground)
            .child(div().font_weight(FontWeight::SEMIBOLD).child(self.title.clone()))
            // A reason can be longer than the window.
            .child(
                div()
                    .id("text")
                    .flex_1()
                    .min_h_0()
                    .overflow_y_scroll()
                    .child(self.text.clone()),
            )
            .child(
                div().flex().justify_end().child(
                    Button::new("ok")
                        .primary()
                        .label("OK")
                        .on_click(cx.listener(|_, _, _, cx| cx.emit(Understood))),
                ),
            )
    }
}
