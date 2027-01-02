//! Cuts a text into lines and lays out each of them by the rules for both directions (UAX 9 and 14).
use std::{cell::Cell as StdCell, ops::Range, rc::Rc};

use gpui_kit::{
    App, Bounds, Hsla, Pixels, Point, ShapedLine, Size, StrikethroughStyle, TextAlign, TextRun, UnderlineStyle, Window,
    fill, point, px, size,
};
use unicode_bidi::{BidiClass, Level, ParagraphBidiInfo, bidi_class};
use unicode_segmentation::UnicodeSegmentation as _;

use super::{
    BOX, Content, Direction, Mark, TextStyle,
    row::{Cell, Row},
};
use crate::{
    fonts::{Face, styled},
    theme::{RADIUS_XS, Theme},
};

/// Code in a line is a little smaller than the text, on a ground that stands out of it (`.markdown-body code`).
const CODE_SIZE: f32 = 0.9;
const CODE_ROOM: Pixels = px(5.);
/// Where something else is drawn in a line (`.chat-citation-pill`).
const BOX_ROOM: Pixels = px(3.);

enum Ink {
    Text(Box<ShapedLine>),
    /// The box with this number.
    Box(usize),
}

/// A stretch of a line with one direction, one font and one look.
struct Piece {
    ink: Ink,
    x: Pixels,
    /// From there to where its letters are drawn. All fonts of a line stand on one baseline.
    shift: Point<Pixels>,
    code: bool,
    width: Pixels,
}

pub(super) struct Layout {
    pub rows: Vec<Row>,
    pieces: Vec<Vec<Piece>>,
    pub line_height: Pixels,
    pub width: Pixels,
}

/// All inputs that affect a [`Layout`]'s geometry or painted ink.
#[derive(Clone)]
pub(super) struct LayoutKey {
    pub content: Rc<Content>,
    pub style: TextStyle,
    pub code_ink: Hsla,
    pub boxes: Vec<Size<Pixels>>,
    pub unfinished: Option<Range<usize>>,
    pub wrap: Option<Pixels>,
    pub scale_factor_bits: u32,
    pub rem_size: Pixels,
}

impl PartialEq for LayoutKey {
    fn eq(&self, other: &Self) -> bool {
        (Rc::ptr_eq(&self.content, &other.content) || *self.content == *other.content)
            && self.style == other.style
            && self.code_ink == other.code_ink
            && self.boxes == other.boxes
            && self.unfinished == other.unfinished
            && self.wrap == other.wrap
            && self.scale_factor_bits == other.scale_factor_bits
            && self.rem_size == other.rem_size
    }
}

#[cfg(test)]
thread_local! {
    static LAYOUT_BUILDS: StdCell<usize> = const { StdCell::new(0) };
}

#[cfg(test)]
pub(super) fn layout_build_count() -> usize {
    LAYOUT_BUILDS.with(StdCell::get)
}

#[cfg(test)]
pub(super) fn reset_layout_build_count() {
    LAYOUT_BUILDS.with(|c| c.set(0));
}

/// What stays the same while the lines of one text are laid out.
struct Maker<'a> {
    content: &'a Content,
    style: &'a TextStyle,
    boxes: &'a [Size<Pixels>],
    /// The part that an input method has not finished yet.
    unfinished: Option<Range<usize>>,
    code_ink: Hsla,
    /// Cached `" "` baseline per line direction (`[ltr, rtl]`), computed at most once per `Maker`.
    baselines: [StdCell<Option<Pixels>>; 2],
    window: &'a Window,
}

fn is_rtl(character: char) -> bool {
    matches!(bidi_class(character), BidiClass::R | BidiClass::AL)
}

/// The direction of a line by its first letter that has one.
pub(crate) fn starts_rtl(line: &str) -> bool {
    line.chars()
        .find_map(|c| (is_rtl(c) || bidi_class(c) == BidiClass::L).then(|| is_rtl(c)))
        .unwrap_or(false)
}

impl Maker<'_> {
    fn mark_at(&self, index: usize) -> Option<&(Range<usize>, Mark)> {
        let marks = &self.content.marks;
        let after = marks.partition_point(|(range, _)| range.end <= index);
        marks.get(after).filter(|(range, _)| range.start <= index)
    }

    /// Everything of this stretch that is set in one way: where it ends, its font and its size.
    fn cut(&self, range: Range<usize>, rtl_line: bool) -> Vec<(Range<usize>, &'static str, Pixels, Mark)> {
        let mut cuts: Vec<(Range<usize>, &'static str, Pixels, Mark)> = Vec::new();
        let mut edge = None;
        for (at, letter) in self.content.text[range.clone()].grapheme_indices(true) {
            let index = range.start + at;
            let end = index + letter.len();
            let first = letter.chars().next().unwrap_or(' ');
            let found = self.mark_at(index);
            let mark = found.map_or(Mark::default(), |(_, mark)| *mark);
            let (family, size) = if mark.code {
                Face::Reading.family(first, false, self.style.size * CODE_SIZE)
            } else {
                self.style.face.family(first, rtl_line, self.style.size)
            };
            let unfinished = self.unfinished.as_ref().is_some_and(|range| range.contains(&index));
            let key = (found.map(|(range, _)| range.start), unfinished);
            match cuts.last_mut() {
                Some(last) if first != BOX && edge == Some(key) && last.1 == family => last.0.end = end,
                _ => cuts.push((index..end, family, size, mark)),
            }
            // A box stands alone.
            edge = (first != BOX).then_some(key);
        }
        cuts
    }

    fn shape(&self, text: String, family: &'static str, size: Pixels, mark: Mark, unfinished: bool) -> ShapedLine {
        let line = |on: bool| on.then_some(px(1.));
        let run = TextRun {
            len: text.len(),
            font: styled(family, self.style.strong || mark.strong, mark.italic),
            color: if mark.code { self.code_ink } else { self.style.ink },
            background_color: None,
            underline: line(unfinished).map(|thickness| UnderlineStyle {
                thickness,
                ..Default::default()
            }),
            strikethrough: line(mark.struck).map(|thickness| StrikethroughStyle {
                thickness,
                ..Default::default()
            }),
        };
        self.window.text_system().shape_line(text.into(), size, &[run], None)
    }

    /// The stretches of one direction in a line, from left to right.
    fn runs(&self, line: &Line, range: Range<usize>) -> Vec<(Range<usize>, bool)> {
        let Some(bidi) = &line.bidi else {
            return vec![(range, false)];
        };
        let start = line.range.start;
        if range.is_empty() {
            return Vec::new();
        }
        let (levels, runs) = bidi.visual_runs(range.start - start..range.end - start);
        runs.into_iter()
            .map(|run| (run.start + start..run.end + start, levels[run.start].is_rtl()))
            .collect()
    }

    fn common_baseline(&self, rtl: bool) -> Pixels {
        let slot = &self.baselines[usize::from(rtl)];
        if let Some(cached) = slot.get() {
            return cached;
        }
        let (family, size) = self.style.face.family(' ', rtl, self.style.size);
        let shaped = self.shape(" ".into(), family, size, Mark::default(), false);
        let value = (self.style.line_height - shaped.ascent - shaped.descent) / 2. + shaped.ascent;
        slot.set(Some(value));
        value
    }

    fn lay(&self, line: &Line, range: Range<usize>) -> (Row, Vec<Piece>) {
        let (mut cells, mut pieces, mut x) = (Vec::new(), Vec::new(), px(0.));
        let baseline = |line: &ShapedLine| (self.style.line_height - line.ascent - line.descent) / 2. + line.ascent;
        let common = self.common_baseline(line.rtl);
        for (run, rtl) in self.runs(line, range.clone()) {
            let mut cuts = self.cut(run, line.rtl);
            if rtl {
                cuts.reverse();
            }
            for (range, family, size, mark) in cuts {
                let text = &self.content.text[range.clone()];
                let first = cells.len();
                if text.starts_with(BOX) {
                    let number = self.content.text[..range.start].matches(BOX).count();
                    let width = self.boxes.get(number).map_or(px(0.), |size| size.width) + BOX_ROOM * 2.;
                    cells.push(Cell {
                        range,
                        left: x,
                        right: x + width,
                        rtl,
                    });
                    pieces.push(Piece {
                        ink: Ink::Box(number),
                        x: x + BOX_ROOM,
                        shift: Point::default(),
                        code: false,
                        width,
                    });
                    x += width;
                    continue;
                }
                // Signs at the edge of a stretch go by the letters beside them. Cut off from those, they need a mark that
                // says the direction, and so does a stretch without letters.
                let strong =
                    |c: Option<char>| c.is_some_and(|c| if rtl { is_rtl(c) } else { bidi_class(c) == BidiClass::L });
                let bare = line.bidi.is_none() || (strong(text.chars().next()) && strong(text.chars().next_back()));
                let mark_of = if bare {
                    ""
                } else if rtl {
                    "\u{200f}"
                } else {
                    "\u{200e}"
                };
                let unfinished = self.unfinished.as_ref().is_some_and(|part| part.contains(&range.start));
                let shaped_text = if mark_of.is_empty() {
                    text.to_owned()
                } else {
                    format!("{mark_of}{text}{mark_of}")
                };
                let shaped = self.shape(shaped_text, family, size, mark, unfinished);
                let room = if mark.code { CODE_ROOM } else { px(0.) };
                let width = shaped.width() + room * 2.;
                // The Mac puts a space at the end of a right-to-left stretch in front of the place that it was given.
                let glyphs = shaped.runs.iter().flat_map(|run| &run.glyphs);
                let out = glyphs
                    .map(|glyph| -glyph.position.x)
                    .max()
                    .unwrap_or_default()
                    .max(px(0.));
                let shift = point(room + out, common - baseline(&shaped));
                cells.extend(letters(
                    &shaped,
                    mark_of.len(),
                    text,
                    range.start,
                    rtl,
                    x + shift.x,
                    shaped.width() - out,
                ));
                // The room beside code belongs to its first and last letter, so that a selection has no gap.
                if let Some(cell) = cells.get_mut(first) {
                    cell.left = x;
                }
                x += width;
                if let Some(cell) = cells.last_mut() {
                    cell.right = x;
                }
                pieces.push(Piece {
                    ink: Ink::Text(Box::new(shaped)),
                    x: x - width,
                    shift,
                    code: mark.code,
                    width,
                });
            }
        }
        let row = Row {
            range,
            cells,
            width: x,
            rtl: line.rtl,
            holds_end: true,
        };
        (row, pieces)
    }

    /// The places where a line that is too long is cut: at the last one that the language allows, or inside a word that
    /// is wider than the line. Spaces at such a place stay out of sight.
    fn breaks(&self, line: &Line, whole: &Row, wrap: Pixels) -> Vec<usize> {
        let text = &self.content.text[line.range.clone()];
        let allowed: Vec<usize> = unicode_linebreak::linebreaks(text)
            .map(|(at, _)| at + line.range.start)
            .collect();
        let mut letters: Vec<(usize, Pixels)> = whole
            .cells
            .iter()
            .map(|cell| (cell.range.start, cell.right - cell.left))
            .collect();
        letters.sort_by_key(|(at, _)| *at);
        let (mut breaks, mut row, mut used, mut last) = (Vec::new(), line.range.start, px(0.), None);
        let mut since_last = px(0.);
        for (at, width) in letters {
            if at > row && allowed.binary_search(&at).is_ok() {
                (last, since_last) = (Some(at), px(0.));
            }
            let is_space = self.content.text[at..].starts_with(char::is_whitespace);
            // Code that goes on in the next line needs the room of its ground at both ends again.
            let room = |at: usize| match self.mark_at(at) {
                Some((range, mark)) if mark.code && range.start < at => CODE_ROOM,
                _ => px(0.),
            };
            if used + width + room(at) > wrap && at > row && !is_space {
                let cut = last.take();
                row = cut.unwrap_or(at);
                used = if cut.is_some() { since_last } else { px(0.) };
                used += room(row);
                since_last = px(0.);
                breaks.push(row);
            }
            used += width;
            since_last += width;
        }
        breaks
    }
}

/// One line as the writer ended it.
struct Line<'a> {
    range: Range<usize>,
    rtl: bool,
    /// Nothing for the usual line, which has nothing that runs the other way.
    bidi: Option<ParagraphBidiInfo<'a>>,
}

impl<'a> Line<'a> {
    fn new(text: &'a str, start: usize, direction: Direction) -> Self {
        let level = match direction {
            Direction::Auto => None,
            Direction::Ltr => Some(Level::ltr()),
            Direction::Rtl => Some(Level::rtl()),
        };
        let turns = |c| {
            !matches!(c, '\0'..='\u{590}')
                && matches!(
                    bidi_class(c),
                    BidiClass::R | BidiClass::AL | BidiClass::AN | BidiClass::RLE | BidiClass::RLO | BidiClass::RLI
                )
        };
        let bidi =
            (direction == Direction::Rtl || text.chars().any(turns)).then(|| ParagraphBidiInfo::new(text, level));
        Self {
            range: start..start + text.len(),
            rtl: bidi.as_ref().is_some_and(|bidi| bidi.paragraph_level.is_rtl()),
            bidi,
        }
    }
}

/// The letters of a stretch from left to right, with the room that each takes. A glyph can stand for several letters, as
/// in "ffi" or "لا", which then share its room, and a letter can have several glyphs.
/// `x` is where its glyphs count from, and `end` how far they go.
fn letters(shaped: &ShapedLine, skip: usize, text: &str, start: usize, rtl: bool, x: Pixels, end: Pixels) -> Vec<Cell> {
    let glyphs: Vec<(Pixels, usize)> = shaped
        .runs
        .iter()
        .flat_map(|run| run.glyphs.iter().map(|glyph| (glyph.position.x, glyph.index)))
        .collect();
    let mut edges: Vec<Pixels> = glyphs.iter().map(|(x, _)| *x).chain([end]).collect();
    edges.sort();
    edges.dedup();
    let starts: Vec<usize> = text.grapheme_indices(true).map(|(at, _)| at).collect();
    let mut rooms: Vec<Option<(Pixels, Pixels)>> = vec![None; starts.len()];
    for (left, index) in glyphs {
        if !(skip..skip + text.len()).contains(&index) {
            continue;
        }
        let right = edges
            .get(edges.partition_point(|edge| *edge <= left))
            .copied()
            .unwrap_or(left);
        let room = &mut rooms[starts.partition_point(|start| *start <= index - skip) - 1];
        *room = Some(room.map_or((left, right), |(a, b)| (a.min(left), b.max(right))));
    }
    let mut cells = Vec::with_capacity(starts.len());
    let mut at = 0;
    while at < starts.len() {
        let next = (at + 1..starts.len())
            .find(|next| rooms[*next].is_some())
            .unwrap_or(starts.len());
        let edge = cells.last().map_or(if rtl { end } else { px(0.) }, |cell: &Cell| {
            if rtl { cell.left - x } else { cell.right - x }
        });
        let (left, right) = rooms[at].unwrap_or((edge, edge));
        let part = (right - left) / (next - at) as f32;
        for letter in at..next {
            let from = if rtl {
                right - part * (letter - at + 1) as f32
            } else {
                left + part * (letter - at) as f32
            };
            let until = starts.get(letter + 1).copied().unwrap_or(text.len());
            cells.push(Cell {
                range: start + starts[letter]..start + until,
                left: x + from,
                right: x + from + part,
                rtl,
            });
        }
        at = next;
    }
    if rtl {
        cells.reverse();
    }
    cells
}

impl Layout {
    pub fn new(
        content: &Content,
        style: &TextStyle,
        boxes: &[Size<Pixels>],
        unfinished: Option<Range<usize>>,
        wrap: Option<Pixels>,
        window: &Window,
        cx: &App,
    ) -> Self {
        #[cfg(test)]
        LAYOUT_BUILDS.with(|c| c.set(c.get() + 1));
        let code_ink = Theme::global(cx).colours.accent_strong.into();
        let maker = Maker {
            content,
            style,
            boxes,
            unfinished,
            code_ink,
            baselines: [StdCell::new(None), StdCell::new(None)],
            window,
        };
        let (mut rows, mut pieces, mut start) = (Vec::new(), Vec::new(), 0);
        for text in content.text.split('\n') {
            let line = Line::new(text, start, content.direction);
            start += text.len() + 1;
            let (whole, drawn) = maker.lay(&line, line.range.clone());
            // Half a pixel, because the width was rounded on its way here.
            let Some(wrap) = wrap.filter(|wrap| whole.width > *wrap + px(0.5)) else {
                rows.push(whole);
                pieces.push(drawn);
                continue;
            };
            let breaks = maker.breaks(&line, &whole, wrap + px(0.5));
            if breaks.is_empty() {
                rows.push(whole);
                pieces.push(drawn);
                continue;
            }
            // GPUI 0.3.0's `ShapedLine::paint` paints whole lines (not sub-ranges), and UAX #9 visual run order plus
            // Arabic/Persian contextual joining can differ at wrap edges, so each wrapped slice is shaped once here.
            let mut from = line.range.start;
            for to in breaks.into_iter().chain([line.range.end]) {
                let is_last = to == line.range.end;
                let seen = if is_last {
                    &content.text[from..to]
                } else {
                    content.text[from..to].trim_end()
                };
                let (row, drawn) = maker.lay(&line, from..from + seen.len());
                let holds_end = is_last || seen.len() < to - from;
                rows.push(Row {
                    range: from..to,
                    holds_end,
                    ..row
                });
                pieces.push(drawn);
                from = to;
            }
        }
        let width = rows.iter().map(|row| row.width).max().unwrap_or_default();
        Self {
            rows,
            pieces,
            line_height: style.line_height,
            width,
        }
    }

    pub fn size(&self) -> Size<Pixels> {
        size(self.width.ceil(), self.line_height * self.rows.len() as f32)
    }

    /// How far a line stands from the left when the text has this much room.
    fn inset(row: &Row, room: Pixels) -> Pixels {
        if row.rtl { room - row.width } else { px(0.) }
    }

    pub fn row_of(&self, index: usize) -> usize {
        self.rows
            .partition_point(|row| row.range.start <= index)
            .saturating_sub(1)
    }

    fn row_at(&self, y: Pixels) -> usize {
        ((y / self.line_height).max(0.) as usize).min(self.rows.len().saturating_sub(1))
    }

    /// The place in the text that is closest to a point, which counts from the corner of the text.
    pub fn index_at(&self, at: Point<Pixels>, room: Pixels) -> usize {
        self.rows
            .get(self.row_at(at.y))
            .map_or(0, |row| row.index_at(at.x - Self::inset(row, room)))
    }

    /// The letter under a point, for the word that a double click means.
    pub fn letter_at(&self, at: Point<Pixels>, room: Pixels) -> usize {
        self.rows
            .get(self.row_at(at.y))
            .map_or(0, |row| row.letter_at(at.x - Self::inset(row, room)))
    }

    /// The place whose caret is closest to a point.
    pub fn stop_at(&self, at: Point<Pixels>, room: Pixels) -> usize {
        self.rows
            .get(self.row_at(at.y))
            .map_or(0, |row| row.stop_at(at.x - Self::inset(row, room)))
    }

    /// Where the caret in front of this place is drawn: its top.
    pub fn caret(&self, index: usize, room: Pixels) -> Point<Pixels> {
        let number = self.row_of(index);
        let x = self
            .rows
            .get(number)
            .map_or(px(0.), |row| Self::inset(row, room) + row.x(index));
        point(x, self.line_height * number as f32)
    }

    /// The place to which Left or Right leads, over the end of a line into the next one.
    pub fn beside(&self, index: usize, left: bool) -> Option<usize> {
        let number = self.row_of(index);
        let row = self.rows.get(number)?;
        row.beside(index, left).or_else(|| {
            let next = if left == row.rtl {
                number + 1
            } else {
                number.checked_sub(1)?
            };
            self.rows.get(next).map(|row| row.edge(!left))
        })
    }

    /// The end of the line on this side.
    pub fn edge(&self, index: usize, left: bool) -> usize {
        self.rows.get(self.row_of(index)).map_or(index, |row| row.edge(left))
    }

    /// The place one line up or down that is closest to `x`.
    pub fn over(&self, index: usize, down: bool, x: Pixels, room: Pixels) -> Option<usize> {
        let number = self.row_of(index);
        let next = if down { number + 1 } else { number.checked_sub(1)? };
        self.rows.get(next).map(|row| row.stop_at(x - Self::inset(row, room)))
    }

    pub fn bands(&self, range: &Range<usize>, room: Pixels) -> Vec<Bounds<Pixels>> {
        let rows = self.rows.iter().enumerate();
        rows.filter(|(_, row)| row.range.start < range.end && row.range.end > range.start)
            .flat_map(|(number, row)| {
                let (x, y) = (Self::inset(row, room), self.line_height * number as f32);
                let band = move |(left, right)| {
                    Bounds::from_corners(point(x + left, y), point(x + right, y + self.line_height))
                };
                row.bands(range).into_iter().map(band)
            })
            .collect()
    }

    /// The left middle of each box.
    pub fn boxes(&self, room: Pixels) -> Vec<(usize, Point<Pixels>)> {
        let mut boxes = Vec::new();
        for (number, (row, pieces)) in self.rows.iter().zip(&self.pieces).enumerate() {
            for piece in pieces {
                if let Ink::Box(place) = piece.ink {
                    let y = self.line_height * (number as f32 + 0.5);
                    boxes.push((place, point(Self::inset(row, room) + piece.x, y)));
                }
            }
        }
        boxes
    }

    pub fn paint(&self, bounds: Bounds<Pixels>, window: &mut Window, cx: &mut App) {
        let code_ground = Theme::global(cx).colours.surface_2;
        let mask = window.content_mask().bounds;
        for (number, (row, pieces)) in self.rows.iter().zip(&self.pieces).enumerate() {
            let corner = bounds.origin + point(Self::inset(row, bounds.size.width), self.line_height * number as f32);
            if corner.y > mask.bottom() || corner.y + self.line_height < mask.top() {
                continue;
            }
            for piece in pieces {
                let Ink::Text(shaped) = &piece.ink else { continue };
                if piece.code {
                    let high = (shaped.ascent + shaped.descent + px(2.)).min(self.line_height);
                    let top = corner + point(piece.x, piece.shift.y + (self.line_height - high) / 2.);
                    window.paint_quad(
                        fill(Bounds::new(top, size(piece.width, high)), code_ground).corner_radii(RADIUS_XS),
                    );
                }
                let at = corner + point(piece.x, px(0.)) + piece.shift;
                if let Err(error) = shaped.paint(at, self.line_height, TextAlign::Left, None, window, cx) {
                    eprintln!("A line of text could not be drawn: {error:#}");
                }
            }
        }
    }
}

#[cfg(test)]
impl Layout {
    /// The family and size of each stretch of the first line that is not a space, by what the text system really took.
    pub fn fonts(&self, cx: &App) -> Vec<(&'static str, Pixels)> {
        use crate::fonts::{MONO, PERSIAN, SYSTEM};
        let mut found = Vec::new();
        for piece in &self.pieces[0] {
            let Ink::Text(shaped) = &piece.ink else { continue };
            for run in &shaped.runs {
                let family = [MONO, PERSIAN, SYSTEM]
                    .into_iter()
                    .find(|family| cx.text_system().resolve_font(&styled(family, false, false)) == run.font_id);
                if let Some(family) = family {
                    found.push((family, shaped.font_size));
                }
            }
        }
        found.dedup();
        found
    }
}
