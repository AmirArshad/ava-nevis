//! The look of the window and of the Kit's components, which keep a theme of their own.
use std::time::Duration;

use avanevis_window::theme::{Look, Theme};
use gpui_kit::{Hsla, TestAppContext, WindowAppearance, base::input::CursorBlink, component};

#[gpui_kit::test]
fn the_components_take_every_look_too(cx: &mut TestAppContext) {
    cx.update(avanevis_window::prepare);
    let expected_blink = CursorBlink::blinking(Duration::from_millis(500)).with_idle_timeout(Duration::from_secs(10));
    cx.update(|cx| {
        assert_eq!(component::Theme::global(cx).cursor_blink, expected_blink);
    });
    for (appearance, more_contrast) in [
        (WindowAppearance::Dark, false),
        (WindowAppearance::Light, false),
        (WindowAppearance::VibrantDark, true),
        (WindowAppearance::VibrantLight, true),
    ] {
        let look = Look::of(appearance, more_contrast);
        cx.update(|cx| {
            Theme::show(look, cx);
            let (ours, kit) = (Theme::global(cx), component::Theme::global(cx));
            assert_eq!(ours.look, look);
            assert_eq!(kit.is_dark(), !look.light);
            assert_eq!(kit.colors.background, Hsla::from(ours.colours.surface_0));
            // A button paints from this copy of the colours.
            assert_eq!(kit.tokens.button_primary, Hsla::from(ours.colours.accent).into());
            assert_eq!(kit.cursor_blink, expected_blink);
        });
    }
}

#[test]
fn more_contrast_makes_tinted_lines_solid() {
    let strength = |more_contrast| {
        let theme = Theme::new(Look {
            light: false,
            more_contrast,
        });
        theme.line(theme.colours.accent, 0.4).a
    };
    assert_eq!((strength(false), strength(true)), (0.4, 1.));
}
