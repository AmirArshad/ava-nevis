//! Places in one line of text: which letter is under the mouse, where the caret stands, and what an arrow key reaches.
use std::ops::Range;

use gpui_kit::{Half as _, Pixels, px};

/// One letter as a person sees it, with all its marks, and the room that it takes in its line.
#[derive(Clone, Debug, PartialEq)]
pub(super) struct Cell {
    pub range: Range<usize>,
    pub left: Pixels,
    pub right: Pixels,
    pub rtl: bool,
}

impl Cell {
    /// The side where its line of thought comes in, and the one where it goes on.
    fn sides(&self) -> (Pixels, Pixels) {
        if self.rtl {
            (self.right, self.left)
        } else {
            (self.left, self.right)
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq)]
pub(super) struct Row {
    /// All of the text that belongs to this line, with the spaces at its end that are not drawn.
    pub range: Range<usize>,
    /// From left to right.
    pub cells: Vec<Cell>,
    pub width: Pixels,
    pub rtl: bool,
    /// Whether a caret behind the last letter stands in this line and not at the start of the next one.
    pub holds_end: bool,
}

impl Row {
    fn last(&self) -> Option<&Cell> {
        self.cells.iter().max_by_key(|cell| cell.range.start)
    }

    /// The end of what is drawn.
    fn end(&self) -> usize {
        self.last().map_or(self.range.start, |cell| cell.range.end)
    }

    /// Where a caret in front of this place is drawn. Each place has one. Where the direction changes, two letters meet at
    /// a place that do not stand together: then the one counts that runs the way of the line, and no two places coincide.
    pub fn x(&self, index: usize) -> Pixels {
        let Some(next) = self.cells.iter().find(|cell| cell.range.contains(&index)) else {
            return match self.last() {
                Some(last) if last.rtl == self.rtl => last.sides().1,
                Some(_) if !self.rtl => self.width,
                _ => px(0.),
            };
        };
        if next.rtl == self.rtl {
            return next.sides().0;
        }
        match self.cells.iter().find(|cell| cell.range.end == index) {
            Some(before) if before.rtl == self.rtl => before.sides().1,
            Some(_) => next.sides().0,
            None if self.rtl => self.width,
            None => px(0.),
        }
    }

    /// The place whose caret is closest.
    pub fn stop_at(&self, x: Pixels) -> usize {
        let closest = self.stops().min_by_key(|(stop, _)| (*stop - x).abs());
        closest.map_or(self.range.start, |(_, index)| index)
    }

    /// Where a selection begins or ends: in front of or behind the letter that is there.
    pub fn index_at(&self, x: Pixels) -> usize {
        let Some(cell) = self.cells.iter().find(|cell| x < cell.right).or(self.cells.last()) else {
            return self.range.start;
        };
        let middle = cell.left + (cell.right - cell.left).half();
        if (x < middle) == cell.rtl {
            cell.range.end
        } else {
            cell.range.start
        }
    }

    /// The letter under this place, or the closest one.
    pub fn letter_at(&self, x: Pixels) -> usize {
        let cell = self.cells.iter().find(|cell| x < cell.right).or(self.cells.last());
        cell.map_or(self.range.start, |cell| cell.range.start)
    }

    fn stops(&self) -> impl Iterator<Item = (Pixels, usize)> {
        let end = self.holds_end.then(|| self.end());
        self.cells
            .iter()
            .map(|cell| cell.range.start)
            .chain(end)
            .map(|index| (self.x(index), index))
    }

    /// The next place that is drawn on this side, so that a key moves the caret the way it points, whatever it passes.
    pub fn beside(&self, index: usize, left: bool) -> Option<usize> {
        let from = self.x(index);
        let way = |x: Pixels| if left { from - x } else { x - from };
        let found = self.stops().filter(|(x, _)| way(*x) > px(0.01));
        found
            .min_by(|a, b| {
                way(a.0)
                    .cmp(&way(b.0))
                    .then(a.1.abs_diff(index).cmp(&b.1.abs_diff(index)))
            })
            .map(|(_, to)| to)
    }

    /// The place at the left or right end.
    pub fn edge(&self, left: bool) -> usize {
        let side = |x: Pixels| if left { -x } else { x };
        self.stops()
            .max_by(|a, b| side(a.0).cmp(&side(b.0)))
            .map_or(self.range.start, |(_, index)| index)
    }

    /// The bands that a selection colours. One for each stretch of letters that stand together.
    pub fn bands(&self, range: &Range<usize>) -> Vec<(Pixels, Pixels)> {
        let mut bands: Vec<(Pixels, Pixels)> = Vec::new();
        for cell in &self.cells {
            if cell.range.start >= range.end || cell.range.end <= range.start {
                continue;
            }
            match bands.last_mut() {
                Some(band) if cell.left - band.1 < px(0.01) => band.1 = cell.right,
                _ => bands.push((cell.left, cell.right)),
            }
        }
        bands
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A line of letters that are all 10 wide, given from left to right as (place, right to left).
    fn row(letters: &[(usize, bool)]) -> Row {
        let cells: Vec<Cell> = letters
            .iter()
            .enumerate()
            .map(|(at, &(index, rtl))| Cell {
                range: index..index + 1,
                left: px(at as f32 * 10.),
                right: px(at as f32 * 10. + 10.),
                rtl,
            })
            .collect();
        Row {
            range: 0..cells.len(),
            width: px(cells.len() as f32 * 10.),
            cells,
            rtl: false,
            holds_end: true,
        }
    }

    /// "ab" and then three right-to-left letters.
    fn mixed() -> Row {
        row(&[(0, false), (1, false), (4, true), (3, true), (2, true)])
    }

    #[test]
    fn a_press_finds_the_letter_under_it_in_both_directions() {
        let row = mixed();
        let found: Vec<usize> = [1., 9., 12., 21., 29., 31., 41., 49., 90.]
            .map(|x| row.index_at(px(x)))
            .into();
        assert_eq!(found, [0, 1, 1, 5, 4, 4, 3, 2, 2]);
        assert_eq!(Row::default().index_at(px(5.)), 0);
    }

    #[test]
    fn an_arrow_moves_the_caret_the_way_it_points_over_every_letter() {
        let row = mixed();
        for (start, left) in [(row.edge(false), true), (row.edge(true), false)] {
            let (mut at, mut steps) = (start, 0);
            while let Some(next) = row.beside(at, left) {
                assert_eq!(row.x(next) < row.x(at), left, "{at} to {next}");
                (at, steps) = (next, steps + 1);
            }
            assert_eq!((steps, at), (5, row.edge(left)));
            assert_eq!(
                at,
                if left { 0 } else { 5 },
                "the ends of the line are those of the text"
            );
        }
    }

    #[test]
    fn a_word_in_the_other_direction_has_a_caret_at_both_its_ends() {
        // Right to left, and in the middle the word "bc".
        let mut row = row(&[(4, true), (3, true), (1, false), (2, false), (0, true)]);
        row.rtl = true;
        let places = [0, 1, 2, 3, 4, 5].map(|index| row.x(index));
        assert_eq!(places, [50., 40., 30., 20., 10., 0.].map(px));
        assert_eq!([21., 39.].map(|x| row.stop_at(px(x))), [3, 1]);
        assert_eq!(
            [21., 39.].map(|x| row.index_at(px(x))),
            [1, 3],
            "a selection goes by the letters"
        );
    }

    #[test]
    fn a_selection_over_a_change_of_direction_has_two_bands() {
        assert_eq!(mixed().bands(&(1..3)), [(px(10.), px(20.)), (px(40.), px(50.))]);
        assert_eq!(mixed().bands(&(0..5)), [(px(0.), px(50.))]);
        assert_eq!(mixed().bands(&(2..2)), []);
    }
}
