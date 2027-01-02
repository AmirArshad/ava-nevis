//! Which way a text runs: the way of most of its letters, not of the first one. A Persian answer often begins with a name.
use unicode_bidi::{BidiClass, bidi_class};

use super::words::source;
use crate::text::{BOX, Content, ISOLATE, ISOLATE_END};

/// The name that an unnamed speaker has in every language.
const SPEAKER: &str = "Speaker ";

/// Whether the text runs from right to left. Code, sources and names of speakers do not count, and quotes only when there
/// is nothing else. Nothing for a text without letters.
pub(super) fn of(content: &Content) -> Option<bool> {
    letters(content, false).or_else(|| letters(content, true))
}

fn letters(content: &Content, with_quotes: bool) -> Option<bool> {
    let text: &str = &content.text;
    let mut code = content
        .marks
        .iter()
        .filter(|(_, mark)| mark.code)
        .map(|(range, _)| range)
        .peekable();
    let (mut first, mut rtl, mut ltr, mut quotes, mut at, mut before) = (None, 0, 0, 0, 0, ' ');
    while let Some(letter) = text[at..].chars().next() {
        while code.next_if(|range| range.end <= at).is_some() {}
        if let Some(range) = code.peek().filter(|range| range.contains(&at)) {
            (at, before) = (range.end, ' ');
            continue;
        }
        let rest = &text[at..];
        let digits = |rest: &str| rest.bytes().take_while(u8::is_ascii_digit).count();
        let skipped = source(rest).or_else(|| {
            let count = digits(rest.strip_prefix(SPEAKER).filter(|_| !before.is_alphanumeric())?);
            (count > 0).then_some(SPEAKER.len() + count)
        });
        if let Some(length) = skipped {
            (at, before) = (at + length, '0');
            continue;
        }
        (at, before) = (at + letter.len_utf8(), letter);
        match letter {
            ISOLATE => quotes += 1,
            ISOLATE_END => quotes -= 1,
            BOX => {}
            _ if letter.is_alphabetic() && (with_quotes || quotes == 0) => {
                let is_rtl = matches!(bidi_class(letter), BidiClass::R | BidiClass::AL);
                first = first.or(Some(is_rtl));
                *(if is_rtl { &mut rtl } else { &mut ltr }) += 1;
            }
            _ => {}
        }
    }
    if rtl == ltr { first } else { Some(rtl > ltr) }
}
