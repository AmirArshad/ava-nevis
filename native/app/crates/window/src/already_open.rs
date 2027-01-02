use gpui_kit::{
    Context, EventEmitter, FocusHandle, FontWeight, IntoElement, Render, Window, actions,
    component::{
        ActiveTheme as _,
        button::{Button, ButtonVariants as _},
    },
    div,
    prelude::*,
};

actions!(already_open, [Understand]);

/// The person has read the message.
pub struct Understood;

/// Another AvaNevis has the library. The words are those of `src/main/app-lock.js`.
pub struct AlreadyOpen {
    focus: FocusHandle,
}

impl EventEmitter<Understood> for AlreadyOpen {}

impl AlreadyOpen {
    pub fn new(window: &mut Window, cx: &mut Context<Self>) -> Self {
        cx.bind_keys(["enter", "escape"].map(|key| gpui_kit::KeyBinding::new(key, Understand, Some("AlreadyOpen"))));
        let focus = cx.focus_handle();
        focus.focus(window, cx);
        Self { focus }
    }
}

impl Render for AlreadyOpen {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        div()
            .key_context("AlreadyOpen")
            .track_focus(&self.focus)
            .on_action(cx.listener(|_, _: &Understand, _, cx| cx.emit(Understood)))
            .size_full()
            .p_6()
            .flex()
            .flex_col()
            .gap_2()
            .bg(cx.theme().background)
            .text_color(cx.theme().foreground)
            .child(
                div()
                    .font_weight(FontWeight::SEMIBOLD)
                    .child("AvaNevis is already open"),
            )
            .child("To use this version, quit the one that’s open first.")
            .child(
                div().mt_auto().flex().justify_end().child(
                    Button::new("ok")
                        .primary()
                        .label("OK")
                        .on_click(cx.listener(|_, _, _, cx| cx.emit(Understood))),
                ),
            )
    }
}
