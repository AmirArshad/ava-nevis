//! The faces of the app, in fixed weights: GPUI takes only the normal weight of a variable font on the Mac. Where the
//! files come from, and how they are made again: `native/app/fonts/`.
use std::borrow::Cow;

use gpui_kit::{App, Font, FontStyle, FontWeight, Pixels, font};

/// The font of the interface is the one of the system.
pub const SYSTEM: &str = ".SystemUIFont";
/// What the person reads and what they pick: transcripts, titles, times, names of models.
pub const MONO: &str = "Cascadia Mono";
/// Text in Arabic script, and right-to-left lines as a whole.
pub const PERSIAN: &str = "Vazirmatn";

pub const NORMAL: FontWeight = FontWeight::NORMAL;
pub const STRONG: FontWeight = FontWeight::SEMIBOLD;

/// Vazirmatn beside Cascadia Mono, which is set smaller than the text should look (`01-foundation.css`, `size-adjust`).
const PERSIAN_BESIDE_MONO: f32 = 1.087;

pub(crate) fn load(cx: &App) {
    let files: [&'static [u8]; 4] = [
        include_bytes!("../../../fonts/CascadiaMono-400.ttf"),
        include_bytes!("../../../fonts/CascadiaMono-600.ttf"),
        include_bytes!("../../../fonts/Vazirmatn-400.ttf"),
        include_bytes!("../../../fonts/Vazirmatn-600.ttf"),
    ];
    // A font of the system stands in for a missing one, so the app still starts.
    if let Err(error) = cx.text_system().add_fonts(files.map(Cow::Borrowed).into()) {
        eprintln!("The fonts of the app could not be loaded: {error:#}");
    }
}

/// What a text is set in, before the script of each part of it is looked at.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Face {
    #[default]
    Interface,
    Reading,
}

/// Whether Vazirmatn draws this character in a left-to-right line, as the `unicode-range` of the page has it.
fn is_arabic(character: char) -> bool {
    matches!(u32::from(character), 0x600..=0x6ff | 0x750..=0x77f | 0x870..=0x89f | 0x8a0..=0x8ff | 0x200c..=0x200d
        | 0xfb50..=0xfdff | 0xfe70..=0xfeff)
}

impl Face {
    /// The family of one character, and its size in a text of this size. A right-to-left line is all Vazirmatn: the wide
    /// spaces of a monospaced face would pull its words apart.
    pub fn family(self, character: char, rtl_line: bool, size: Pixels) -> (&'static str, Pixels) {
        match self {
            Self::Reading if rtl_line || is_arabic(character) => (PERSIAN, size * PERSIAN_BESIDE_MONO),
            Self::Reading => (MONO, size),
            Self::Interface if rtl_line || is_arabic(character) => (PERSIAN, size),
            Self::Interface => (SYSTEM, size),
        }
    }
}

pub fn styled(family: &'static str, strong: bool, italic: bool) -> Font {
    Font {
        weight: if strong { STRONG } else { NORMAL },
        style: if italic { FontStyle::Italic } else { FontStyle::Normal },
        ..font(family)
    }
}

#[cfg(test)]
mod tests {
    use gpui_kit::px;

    use super::*;

    #[test]
    fn persian_has_its_own_font_and_fills_a_right_to_left_line() {
        let of = |face: Face, character, rtl| face.family(character, rtl, px(10.));
        assert_eq!(of(Face::Reading, 'a', false), (MONO, px(10.)));
        assert_eq!(of(Face::Reading, 'س', false), (PERSIAN, px(10.87)));
        assert_eq!(of(Face::Reading, 'a', true), (PERSIAN, px(10.87)));
        assert_eq!(of(Face::Interface, 'a', false), (SYSTEM, px(10.)));
        assert_eq!(of(Face::Interface, 'س', false), (PERSIAN, px(10.)));
        assert_eq!(
            of(Face::Reading, '本', false),
            (MONO, px(10.)),
            "the system finds a font for the rest"
        );
    }
}
