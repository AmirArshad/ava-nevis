//! What stands in a stretch of plain words: tags, quotes and sources.
use crate::text::{ISOLATE, ISOLATE_END};

/// Tags that only shape a text. They are left out. Any other one may be meant as words, such as the end of `vector<int>`.
const SHAPING: [&str; 32] = [
    "b",
    "blockquote",
    "br",
    "code",
    "del",
    "div",
    "em",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "hr",
    "i",
    "li",
    "mark",
    "ol",
    "p",
    "pre",
    "s",
    "small",
    "span",
    "strong",
    "sub",
    "sup",
    "table",
    "tbody",
    "thead",
    "tr",
    "u",
    "ul",
];
/// Those that stand between two words without a line of their own.
const CELLS: [&str; 2] = ["td", "th"];
/// Those that go on in the same line.
const IN_LINE: [&str; 13] = [
    "b", "code", "del", "em", "i", "mark", "s", "small", "span", "strong", "sub", "sup", "u",
];

/// The name of the tag that begins here, in small letters, and how long it is.
fn tag(text: &str) -> Option<(String, usize)> {
    let rest = text.strip_prefix('<')?;
    let rest = rest.strip_prefix('/').unwrap_or(rest);
    let name = &rest[..rest.find(|c: char| !c.is_ascii_alphanumeric())?];
    if !rest[name.len()..].starts_with(['>', '/']) && !rest[name.len()..].starts_with(char::is_whitespace) {
        return None;
    }
    let mut quote = None;
    for (at, character) in text.char_indices() {
        match (quote, character) {
            (None, '>') => return Some((name.to_ascii_lowercase(), at + 1)),
            (None, '"' | '\'') => quote = Some(character),
            (Some(open), _) if open == character => quote = None,
            _ => {}
        }
    }
    None
}

/// The words without tags that shape them. `<br>` and the edges of blocks end a line, and so does the end of a line if
/// `breaks`. Otherwise it is a space.
pub(super) fn without_tags(text: &str, breaks: bool) -> String {
    let mut words = String::with_capacity(text.len());
    let mut rest = text;
    // Behind the last `>` no tag ends, so nothing there has to be searched.
    while let Some(at) = rest.find(['<', '\n']) {
        words.push_str(&rest[..at]);
        rest = &rest[at..];
        if let Some(after) = rest.strip_prefix('\n') {
            words.push(if breaks { '\n' } else { ' ' });
            rest = after;
            continue;
        }
        // A tag is short. A search to the end for each `<` would take very long in a text that is full of them.
        let near = &rest[..rest.floor_char_boundary(1000)];
        match tag(near) {
            Some((name, length)) if name == "br" => {
                words.push('\n');
                rest = &rest[length..];
            }
            Some((name, length)) if CELLS.contains(&name.as_str()) => {
                words.push(' ');
                rest = &rest[length..];
            }
            Some((name, length)) if SHAPING.contains(&name.as_str()) => {
                if !IN_LINE.contains(&name.as_str()) && !words.is_empty() && !words.ends_with('\n') {
                    words.push('\n');
                }
                rest = &rest[length..];
            }
            _ => {
                words.push('<');
                rest = &rest[1..];
            }
        }
    }
    words.push_str(rest);
    words
}

/// How a quote ends, by the sign that opens it: what closes it, what cannot be in it, and whether it stands apart from
/// the letters around it. In Swedish and Finnish both signs are the same, and a German one can turn inwards.
struct Quote {
    closes: &'static str,
    never_inside: &'static str,
    apart: bool,
    /// Whether the words touch both signs. A sign that closes other quotes opens one only then.
    tight: bool,
}

fn quote(open: char) -> Option<Quote> {
    let (closes, never_inside, apart, tight) = match open {
        '"' => ("\"", "\"", true, false),
        '“' => ("”", "“”", false, false),
        '„' => ("“”", "„“”", false, false),
        '«' => ("»", "«»", false, false),
        '「' => ("」", "「」", false, false),
        '『' => ("』", "『』", false, false),
        '”' => ("”", "“”", true, true),
        '»' => ("«»", "«»", true, true),
        // An apostrophe is the same sign as the end, so the quote goes on over those inside of words.
        '‘' => ("’", "‘", true, true),
        _ => return None,
    };
    Some(Quote {
        closes,
        never_inside,
        apart,
        tight,
    })
}

fn joins(character: Option<char>) -> bool {
    character.is_some_and(|c| c.is_alphanumeric() || c == '_')
}

/// Where the quote that opens at the start of `text` closes: the place of its last sign.
fn quote_end(text: &str, before: Option<char>) -> Option<usize> {
    let open = text.chars().next()?;
    let quote = quote(open)?;
    let inside = &text[open.len_utf8()..];
    if quote.apart && joins(before) || quote.tight && inside.starts_with(char::is_whitespace) {
        return None;
    }
    if open == '‘' && inside.len() >= 2 && inside.as_bytes()[..2].iter().all(u8::is_ascii_digit) {
        // A year, as in ‘90s.
        let after = inside[2..].strip_prefix('s').unwrap_or(&inside[2..]);
        if !joins(after.chars().next()) {
            return None;
        }
    }
    let mut last = None;
    for (at, character) in inside.char_indices() {
        let closes = quote.closes.contains(character)
            && last.is_some()
            && !(quote.apart && joins(inside[at + character.len_utf8()..].chars().next()))
            && !(quote.tight && last.is_some_and(char::is_whitespace));
        if closes {
            return Some(open.len_utf8() + at);
        }
        if character == '\n' || quote.never_inside.contains(character) {
            return None;
        }
        last = Some(character);
    }
    None
}

/// The place of the words in brackets that follow a quote, which translate it.
fn translation(text: &str) -> Option<std::ops::Range<usize>> {
    let inside = text.trim_start().strip_prefix('(')?;
    let start = text.len() - inside.len();
    let end = start + inside.find(['(', ')', '\n'])?;
    (text[end..].starts_with(')') && end > start).then_some(start..end)
}

/// Marks the words of each quote and of its translation, which can run the other way than the text around them. The same
/// quotes as in `answer_language.py`.
pub(super) fn isolate_quotes(text: &str) -> String {
    let mut marked = String::with_capacity(text.len());
    let (mut done, mut at) = (0, 0);
    while let Some(character) = text[at..].chars().next() {
        let Some(end) = quote_end(&text[at..], text[..at].chars().next_back()) else {
            at += character.len_utf8();
            continue;
        };
        let inside = at + character.len_utf8()..at + end;
        at = inside.end + text[inside.end..].chars().next().map_or(0, char::len_utf8);
        let translated = translation(&text[at..]).map(|range| range.start + at..range.end + at);
        for range in [Some(inside), translated].into_iter().flatten() {
            marked.push_str(&text[done..range.start]);
            marked.push(ISOLATE);
            marked.push_str(&text[range.clone()]);
            marked.push(ISOLATE_END);
            (done, at) = (range.end, at.max(range.end));
        }
    }
    marked.push_str(&text[done..]);
    marked
}

/// A part of the words of an answer.
pub(super) enum Piece<'a> {
    Words(&'a str),
    /// The name of a source, as in `[E1]`.
    Source(&'a str),
}

/// The length of a source that begins here, with its brackets.
pub(super) fn source(text: &str) -> Option<usize> {
    let digits = text.strip_prefix("[E")?;
    let count = digits.bytes().take_while(u8::is_ascii_digit).count();
    (count > 0 && digits[count..].starts_with(']')).then_some(count + 3)
}

impl<'a> Piece<'a> {
    pub fn all(text: &'a str) -> Vec<Self> {
        let (mut pieces, mut done) = (Vec::new(), 0);
        for (at, _) in text.match_indices('[') {
            if let Some(length) = source(&text[at..]) {
                pieces.push(Self::Words(&text[done..at]));
                pieces.push(Self::Source(&text[at + 1..at + length - 1]));
                done = at + length;
            }
        }
        pieces.push(Self::Words(&text[done..]));
        pieces.retain(|piece| !matches!(piece, Self::Words("")));
        pieces
    }
}
