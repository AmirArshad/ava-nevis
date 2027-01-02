//! Every colour, size and space of the app. The values are those of the page before v0.6.0 (`src/renderer/styles/01`, `22`
//! and `23`), and `tests/js/more-contrast.test.js` compares the two for as long as that page exists.
use std::time::Duration;

use gpui_kit::{App, Global, Hsla, Pixels, Rgba, WindowAppearance, base::input::CursorBlink, component, px};

/// Which of the four looks is shown.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Look {
    pub light: bool,
    /// "Increase contrast" of the system.
    pub more_contrast: bool,
}

impl Look {
    pub fn of(appearance: WindowAppearance, more_contrast: bool) -> Self {
        let light = matches!(appearance, WindowAppearance::Light | WindowAppearance::VibrantLight);
        Self { light, more_contrast }
    }
}

const fn colour(rgba: u32) -> Rgba {
    let [r, g, b, a] = rgba.to_be_bytes();
    Rgba {
        r: r as f32 / 255.,
        g: g as f32 / 255.,
        b: b as f32 / 255.,
        a: a as f32 / 255.,
    }
}

/// One line for each colour: dark, light, dark with more contrast, light with more contrast.
macro_rules! colours {
    ($($name:ident: $dark:literal, $light:literal, $more_dark:literal, $more_light:literal;)*) => {
        #[derive(Clone, Copy, Debug)]
        pub struct Colours {
            $(pub $name: Rgba,)*
        }

        impl Colours {
            const DARK: Self = Self { $($name: colour($dark),)* };
            const LIGHT: Self = Self { $($name: colour($light),)* };
            const MORE_DARK: Self = Self { $($name: colour($more_dark),)* };
            const MORE_LIGHT: Self = Self { $($name: colour($more_light),)* };
        }
    };
}

#[rustfmt::skip]
colours! {
    // Grounds, from the page up to what lies highest.
    surface_0: 0x101214ff, 0xeceff4ff, 0x101214ff, 0xeceff4ff;
    surface_1: 0x171a1dff, 0xf7f9fcff, 0x171a1dff, 0xf7f9fcff;
    surface_2: 0x202428ff, 0xe7ebf1ff, 0x202428ff, 0xe7ebf1ff;
    surface_3: 0x252a2eff, 0xdee3eaff, 0x252a2eff, 0xdee3eaff;
    surface_4: 0x2b3136ff, 0xd6dce5ff, 0x2b3136ff, 0xd6dce5ff;

    // Lines.
    hairline: 0x343a40ff, 0xcbd1daff, 0x9ba4abff, 0x59616cff;
    hairline_strong: 0x434a50ff, 0xabb4c2ff, 0xb4bcc2ff, 0x444b55ff;
    hairline_soft: 0x292e32ff, 0xd8dde4ff, 0x9ba4abff, 0x59616cff;

    // At least 4.5 to 1: `text_tertiary` up to `surface_2`. `text_quaternary` is for marks and lines, never for words.
    text_primary: 0xe7e9e6ff, 0x101112ff, 0xffffffff, 0x000000ff;
    text_secondary: 0xb8bfbcff, 0x34393eff, 0xe3e8e5ff, 0x1b1f23ff;
    text_tertiary: 0x848c89ff, 0x545a5dff, 0xc9d0cdff, 0x2c3236ff;
    text_quaternary: 0x626966ff, 0x727b86ff, 0xb0b8b4ff, 0x454c54ff;

    // The accent, and good, danger, warning.
    accent: 0xb8a8c9ff, 0x4b3962ff, 0xdccfebff, 0x38274fff;
    accent_strong: 0xd0c2deff, 0x38254eff, 0xf4eefbff, 0x28183bff;
    accent_deep: 0x7a6d8cff, 0x68587eff, 0xc3b2d8ff, 0x443259ff;
    accent_soft: 0xb8a8c924, 0x4b396224, 0xdccfeb24, 0x38274f24;
    accent_glow: 0xb8a8c938, 0x4b396238, 0xdccfeb38, 0x38274f38;
    accent_line: 0xb8a8c9b8, 0x4b3962b8, 0xdccfebff, 0x38274fff;
    emerald: 0x65ad8aff, 0x175338ff, 0xa3e2c3ff, 0x0b3d27ff;
    emerald_soft: 0x65ad8a21, 0x17533814, 0x65ad8a21, 0x0b3d2714;
    emerald_glow: 0x65ad8a3d, 0x1753383d, 0x65ad8a3d, 0x0b3d273d;
    crimson: 0xdf6b6bff, 0x992629ff, 0xffc0c0ff, 0x741115ff;
    crimson_soft: 0xdf6b6b24, 0x99262914, 0xdf6b6b24, 0x74111514;
    crimson_glow: 0xdf6b6b47, 0x99262947, 0xdf6b6b47, 0x74111547;
    amber: 0xd2a85cff, 0x5c3b07ff, 0xf5d596ff, 0x432a03ff;
    amber_soft: 0xd2a85c24, 0xf7f9fcff, 0xd2a85c24, 0xf7f9fcff;
    sky: 0xa8b0c8ff, 0x35415eff, 0xcdd6f0ff, 0x222c47ff;

    // The speakers, in the order in which they first speak.
    speaker_1: 0xc9b8dcff, 0x4c2173ff, 0xedd9faff, 0x4a1772ff;
    speaker_2: 0x9fb0d8ff, 0x283e7dff, 0xb4cffbff, 0x162567ff;
    speaker_3: 0xd3a9c0ff, 0x6a244cff, 0xfabfd8ff, 0x63153cff;
    speaker_4: 0x8fb6c4ff, 0x1b4657ff, 0xabe8f7ff, 0x073b4bff;
    speaker_5: 0xb0a0c0ff, 0x24521aff, 0xdbc3f3ff, 0x0c4106ff;
    speaker_6: 0xd8c6b8ff, 0x452a16ff, 0xf9e3ccff, 0x341805ff;

    // What lies over a ground: give it a strength with `Theme::tint`.
    lift: 0xffffffff, 0x101112ff, 0xffffffff, 0x101112ff;
    shine: 0xffffffff, 0xffffffff, 0xffffffff, 0xffffffff;
    shade: 0x000000ff, 0x000000ff, 0x000000ff, 0x000000ff;
    well_shade: 0x000000ff, 0x000000ff, 0x000000ff, 0x000000ff;
    scrim: 0x000000ff, 0x232b38ff, 0x000000ff, 0x232b38ff;
    veil: 0x080a0bff, 0x232b38ff, 0x080a0bff, 0x232b38ff;
    veil_under: 0x08090cff, 0x232b38ff, 0x08090cff, 0x232b38ff;
    mute_cover: 0x0c0c10ff, 0xf7f9fcff, 0x0c0c10ff, 0xf7f9fcff;
    rail: 0x0a0b0fff, 0xeceff4ff, 0x0a0b0fff, 0xeceff4ff;
    topbar: 0x0f1117ff, 0xeceff4ff, 0x0f1117ff, 0xeceff4ff;

    // Warnings, notices and states with a hue of their own.
    warn: 0xf59e0bff, 0x7a4a00ff, 0xffd071ff, 0x4d2e00ff;
    gold: 0xebb45aff, 0x5c3b07ff, 0xfad48cff, 0x432a03ff;
    alarm: 0xef4444ff, 0x992629ff, 0xffb5b5ff, 0x741115ff;
    notice: 0xf5c85aff, 0xf5c85aff, 0xf5c85aff, 0xf5c85aff;
    notice_line: 0xb48c3cff, 0x805c14ff, 0xf5d596ff, 0x4d2e00ff;
    notice_busy: 0xa08c50ff, 0x805c14ff, 0xf5d596ff, 0x4d2e00ff;
    notice_spin: 0x786428ff, 0x5c3b07ff, 0xf5d596ff, 0x432a03ff;
    stone: 0xa8a29eff, 0x545a5dff, 0xd6d1cdff, 0x30363aff;
    stone_fill: 0x78716cff, 0x727b86ff, 0x78716cff, 0x727b86ff;
    danger_line: 0xd65c5cff, 0x992629ff, 0xffb5b5ff, 0x741115ff;
    retry_line: 0xe07a7aff, 0x992629ff, 0xffb5b5ff, 0x741115ff;
    success_fill: 0x162922ff, 0xe1f2e9ff, 0x162922ff, 0xe1f2e9ff;

    // Inks and fills that only one kind of thing uses.
    on_fill: 0xffffffff, 0xffffffff, 0x101214ff, 0xffffffff;
    thumb: 0xffffffff, 0x4b3962ff, 0xffffffff, 0x38274fff;
    discard_top: 0x5c6575ff, 0xe7ebf1ff, 0x5c6575ff, 0xe7ebf1ff;
    discard_bottom: 0x454c59ff, 0xdee3eaff, 0x454c59ff, 0xdee3eaff;
    btn_danger_hover_ink: 0xff6b6fff, 0x81232aff, 0xffc9c9ff, 0x610c10ff;
    danger_ink: 0xe18787ff, 0x992629ff, 0xffb5b5ff, 0x741115ff;
    danger_hover_ink: 0xf0a0a0ff, 0x81232aff, 0xffc9c9ff, 0x610c10ff;
    presence_recording_ink: 0xfecacaff, 0x81232aff, 0xfecacaff, 0x610c10ff;
    presence_warn_ink: 0xfde68aff, 0x5c3b07ff, 0xfde68aff, 0x432a03ff;
    presence_cancel_ink: 0xe7e5e4ff, 0x34393eff, 0xe7e5e4ff, 0x1b1f23ff;
    emerald_hover_ink: 0x84caa7ff, 0x0f3f2aff, 0xcdf7e2ff, 0x072d1cff;
    emerald_hover_fill: 0x7bc09eff, 0x0f3f2aff, 0xbaf0d5ff, 0x072d1cff;
    notice_amber_ink: 0xe8c783ff, 0x5c3b07ff, 0xf9dfaeff, 0x432a03ff;
    notice_crimson_ink: 0xf0a0a0ff, 0x81232aff, 0xffc4c4ff, 0x610c10ff;
    callout_amber_ink: 0xf3d79eff, 0x5c3b07ff, 0xf9dfaeff, 0x432a03ff;
    callout_crimson_ink: 0xf4b6b6ff, 0x81232aff, 0xffc9c9ff, 0x610c10ff;
    model_loaded_ink: 0xbcebd2ff, 0x103522ff, 0xbcebd2ff, 0x072d1cff;
    unload_hover_ink: 0xffd0d0ff, 0x81232aff, 0xffdedeff, 0x4f0709ff;
    success_ink: 0xaee2c8ff, 0x103522ff, 0xaee2c8ff, 0x072d1cff;
    card_unsupported: 0x1c2023ff, 0xe7ebf1ff, 0x1c2023ff, 0xe7ebf1ff;

    // The rows of recordings.
    row_tertiary: 0x8d9592ff, 0x50565cff, 0xc9d0cdff, 0x30363aff;
    row_selected_ink: 0xa3aba8ff, 0x43494fff, 0xe3e8e5ff, 0x1b1f23ff;
    row_failed_ink: 0xe98b8bff, 0x81232aff, 0xffb5b5ff, 0x610c10ff;
    row_line: 0x262b2fff, 0xd8dde4ff, 0x9ba4abff, 0x59616cff;

    // The dots and tints of the tags.
    tag_meeting: 0xb8a8c9ff, 0x604676ff, 0xdcc2eeff, 0x401f50ff;
    tag_appointment: 0xa8b0c8ff, 0x516284ff, 0xcddbf6ff, 0x273356ff;
    tag_call: 0x8ba8c4ff, 0x35678cff, 0xa0d1f6ff, 0x0a4265ff;
    tag_interview: 0x7cb8b2ff, 0x23665fff, 0x8ceae9ff, 0x0e423dff;
    tag_lecture: 0xc3b5dbff, 0x715791ff, 0xe8d4fbff, 0x522f6aff;
    tag_podcast: 0xc49eb8ff, 0x824664ff, 0xf5bbdaff, 0x642540ff;
    tag_video: 0x98a6d4ff, 0x435e99ff, 0xbcc8fbff, 0x2a3977ff;
    tag_voice_note: 0x65ad8aff, 0x216646ff, 0x7ae1a6ff, 0x044628ff;
    tag_brainstorm: 0x88b498ff, 0x416c48ff, 0xaee8b9ff, 0x2e3e0eff;
    tag_music: 0xd2a85cff, 0x805918ff, 0xf8c652ff, 0x543606ff;
    tag_other: 0x838b88ff, 0x545a5dff, 0xc9d0cdff, 0x30363aff;

    // Where one look needs another ground or line than the rule of the others.
    success_line: 0x65ad8a7a, 0x759e89ff, 0xa3e2c3ff, 0x0b3d27ff;
    bar_empty: 0x343a40ff, 0xcbd1daff, 0x2b3136ff, 0xd6dce5ff;
    discard_ink: 0xffffffff, 0x101112ff, 0xffffffff, 0x000000ff;
}

pub const SPACE_1: Pixels = px(4.);
pub const SPACE_2: Pixels = px(8.);
pub const SPACE_3: Pixels = px(12.);
pub const SPACE_4: Pixels = px(16.);
pub const SPACE_5: Pixels = px(24.);
pub const SPACE_6: Pixels = px(32.);

pub const RADIUS_XS: Pixels = px(4.);
pub const RADIUS_SM: Pixels = px(6.);
pub const RADIUS_MD: Pixels = px(8.);
pub const RADIUS_LG: Pixels = px(10.);
pub const RADIUS_XL: Pixels = px(12.);

pub const RAIL_WIDTH: Pixels = px(56.);
pub const RAIL_BUTTON: Pixels = px(36.);
pub const TOP_BAR_HEIGHT: Pixels = px(56.);
pub const ROW_HEIGHT: Pixels = px(42.);

/// The sizes of text that the page uses most.
pub const TEXT_XS: Pixels = px(11.);
pub const TEXT_SM: Pixels = px(12.);
pub const TEXT_MD: Pixels = px(13.);
pub const TEXT_LG: Pixels = px(14.);

#[derive(Clone, Copy, Debug)]
pub struct Theme {
    pub look: Look,
    pub colours: Colours,
}

impl Global for Theme {}

impl Theme {
    pub const fn new(look: Look) -> Self {
        let colours = match (look.light, look.more_contrast) {
            (false, false) => Colours::DARK,
            (true, false) => Colours::LIGHT,
            (false, true) => Colours::MORE_DARK,
            (true, true) => Colours::MORE_LIGHT,
        };
        Self { look, colours }
    }

    pub fn global(cx: &App) -> &Self {
        cx.global::<Self>()
    }

    /// A ground that lets through what is below it.
    pub fn tint(colour: Rgba, strength: f32) -> Hsla {
        Hsla::from(colour).alpha(strength)
    }

    /// A tinted line with its usual strength. With more contrast it is solid.
    pub fn line(&self, colour: Rgba, strength: f32) -> Hsla {
        Self::tint(colour, if self.look.more_contrast { 1. } else { strength })
    }

    /// Shows this look in every window, also in the components of the Kit.
    pub fn show(look: Look, cx: &mut App) {
        let theme = Self::new(look);
        cx.set_global(theme);
        let mode = if look.light {
            component::ThemeMode::Light
        } else {
            component::ThemeMode::Dark
        };
        component::Theme::change(mode, None, cx);
        // Only after the change, which loads the Kit's own colours of that mode.
        component::Theme::update(cx, |kit| theme.give_to(kit));
    }

    fn give_to(&self, kit: &mut component::Theme) {
        let c = &self.colours;
        kit.radius = RADIUS_SM;
        kit.radius_lg = RADIUS_LG;
        kit.font_size = TEXT_LG;
        kit.mono_font_size = TEXT_MD;
        // A caret that blinks for ever makes the Mac hold about 120 MB for drawing, for as long as a field has the
        // focus. Setting it here keeps it across every look change and avoids a second theme update at startup.
        kit.cursor_blink = CursorBlink::blinking(Duration::from_millis(500)).with_idle_timeout(Duration::from_secs(10));
        let to = &mut kit.colors;
        for (to, from) in [
            (&mut to.background, c.surface_0),
            (&mut to.foreground, c.text_primary),
            (&mut to.muted, c.surface_2),
            (&mut to.muted_foreground, c.text_tertiary),
            (&mut to.border, c.hairline),
            (&mut to.input, c.hairline_strong),
            (&mut to.ring, c.accent),
            (&mut to.caret, c.accent),
            (&mut to.selection, c.accent_glow),
            (&mut to.primary, c.accent),
            (&mut to.primary_hover, c.accent_strong),
            (&mut to.primary_active, c.accent_strong),
            (&mut to.primary_foreground, c.surface_0),
            (&mut to.button_primary, c.accent),
            (&mut to.button_primary_hover, c.accent_strong),
            (&mut to.button_primary_active, c.accent_strong),
            (&mut to.button_primary_foreground, c.surface_0),
            (&mut to.secondary, c.surface_3),
            (&mut to.secondary_hover, c.surface_4),
            (&mut to.secondary_active, c.surface_4),
            (&mut to.secondary_foreground, c.text_primary),
            (&mut to.accent, c.surface_3),
            (&mut to.accent_foreground, c.text_primary),
            (&mut to.popover, c.surface_1),
            (&mut to.popover_foreground, c.text_primary),
            (&mut to.list, c.surface_1),
            (&mut to.list_hover, c.surface_2),
            (&mut to.list_active, c.surface_4),
            (&mut to.link, c.accent_strong),
            (&mut to.danger, c.crimson),
            (&mut to.danger_foreground, c.surface_0),
            (&mut to.success, c.emerald),
            (&mut to.success_foreground, c.surface_0),
            (&mut to.warning, c.amber),
            (&mut to.warning_foreground, c.surface_0),
            (&mut to.progress_bar, c.accent),
            (&mut to.scrollbar_thumb, c.hairline_strong),
            (&mut to.scrollbar_thumb_hover, c.text_quaternary),
        ] {
            *to = from.into();
        }
    }
}
