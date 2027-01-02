//! Text that GPUI 0.3.0 cannot do by itself. It lays a paragraph out as one line and cuts that in the order of drawing,
//! so the end of a long right-to-left text stands in its first line, right-aligned text cannot be selected, and the arrow
//! keys go by the order of the letters. Here lines are cut first and then each is laid out by the rules for both directions.
mod field;
mod layout;
mod paragraph;
mod row;
mod selection;
#[cfg(test)]
mod tests;

pub use field::{FieldEvent, TextField};
pub(crate) use layout::starts_rtl;
pub use paragraph::Paragraph;
pub use selection::{Part, Scroller, SelectableText, TextSelection};

use std::ops::Range;

use gpui_kit::{App, Hsla, Pixels, SharedString};

use crate::{fonts::Face, theme::Theme};

pub(crate) fn bind_keys(cx: &mut App) {
    selection::bind_keys(cx);
    field::bind_keys(cx);
}

/// Which side a text starts on.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Direction {
    /// Each line of the text by its first letter that has a direction.
    #[default]
    Auto,
    Ltr,
    Rtl,
}

/// What a part of a text has that the rest has not.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Mark {
    pub strong: bool,
    pub italic: bool,
    pub struck: bool,
    pub code: bool,
}

/// A text and its marks, which are in order and do not overlap.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Content {
    pub text: SharedString,
    pub marks: Vec<(Range<usize>, Mark)>,
    pub direction: Direction,
}

impl<T: Into<SharedString>> From<T> for Content {
    fn from(text: T) -> Self {
        Self {
            text: text.into(),
            ..Self::default()
        }
    }
}

/// Stands in a text where something else is drawn in the line. It has no direction of its own, like the real thing on a page.
pub(crate) const BOX: char = '\u{fffc}';
/// Around a quote, so that it keeps its own order and does not change the one around it.
pub(crate) const ISOLATE: char = '\u{2068}';
pub(crate) const ISOLATE_END: char = '\u{2069}';

/// How a whole text is set.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct TextStyle {
    pub face: Face,
    pub size: Pixels,
    pub line_height: Pixels,
    pub ink: Hsla,
    pub strong: bool,
}

impl TextStyle {
    pub fn new(face: Face, size: Pixels, line_height: f32, cx: &App) -> Self {
        Self {
            face,
            size,
            line_height: size * line_height,
            ink: Theme::global(cx).colours.text_primary.into(),
            strong: false,
        }
    }

    pub fn strong(mut self) -> Self {
        self.strong = true;
        self
    }

    pub fn ink(mut self, ink: impl Into<Hsla>) -> Self {
        self.ink = ink.into();
        self
    }
}
