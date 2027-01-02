//! Places in one line of text: which letter is under the mouse, where the caret stands, and what an arrow key reaches.
use std::{collections::HashMap, ops::Range};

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
        let closest = self.stops().into_iter().min_by_key(|(stop, _)| (*stop - x).abs());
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

    /// All caret stops in one linear pass over visual `cells`.
    fn stops(&self) -> Vec<(Pixels, usize)> {
        let mut out = Vec::with_capacity(self.cells.len() + usize::from(self.holds_end));
        let mut by_end: Option<HashMap<usize, (bool, Pixels)>> = None;
        let mut last: Option<&Cell> = None;
        for (i, cell) in self.cells.iter().enumerate() {
            if last.is_none_or(|prev| cell.range.start > prev.range.start) {
                last = Some(cell);
            }
            let x = if cell.rtl == self.rtl {
                cell.sides().0
            } else {
                let adj = if cell.rtl {
                    self.cells.get(i + 1)
                } else {
                    i.checked_sub(1).and_then(|j| self.cells.get(j))
                };
                if let Some(before) = adj.filter(|prev| prev.range.end == cell.range.start) {
                    if before.rtl == self.rtl {
                        before.sides().1
                    } else {
                        cell.sides().0
                    }
                } else {
                    let map = by_end.get_or_insert_with(|| {
                        self.cells.iter().map(|c| (c.range.end, (c.rtl, c.sides().1))).collect()
                    });
                    match map.get(&cell.range.start) {
                        Some(&(prev_rtl, prev_out)) if prev_rtl == self.rtl => prev_out,
                        Some(_) => cell.sides().0,
                        None if self.rtl => self.width,
                        None => px(0.),
                    }
                }
            };
            out.push((x, cell.range.start));
        }
        if self.holds_end {
            let end_index = last.map_or(self.range.start, |cell| cell.range.end);
            let end_x = match last {
                Some(last) if last.rtl == self.rtl => last.sides().1,
                Some(_) if !self.rtl => self.width,
                _ => px(0.),
            };
            out.push((end_x, end_index));
        }
        out
    }

    /// The next place that is drawn on this side, so that a key moves the caret the way it points, whatever it passes.
    pub fn beside(&self, index: usize, left: bool) -> Option<usize> {
        let from = self.x(index);
        let way = |x: Pixels| if left { from - x } else { x - from };
        let found = self.stops().into_iter().filter(|(x, _)| way(*x) > px(0.01));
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
        let (Some(first), Some(last)) = (self.cells.first(), self.cells.last()) else {
            return self.range.start;
        };
        let unique_left = first.left < first.right && self.cells.get(1).is_none_or(|c| c.left > first.left);
        let unique_right = last.left < last.right
            && self
                .cells
                .len()
                .checked_sub(2)
                .and_then(|i| self.cells.get(i))
                .is_none_or(|c| c.right < last.right);
        if left && !self.rtl && !first.rtl && unique_left && first.range.start == self.range.start {
            return first.range.start;
        }
        if !left && self.rtl && last.rtl && unique_right && last.range.start == self.range.start {
            return last.range.start;
        }
        if !left && !self.rtl && self.holds_end && !last.rtl && unique_right {
            return last.range.end;
        }
        if left && self.rtl && self.holds_end && first.rtl && unique_left {
            return first.range.end;
        }
        let side = |x: Pixels| if left { -x } else { x };
        self.stops()
            .into_iter()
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

    #[test]
    fn linear_stops_and_edge_match_x_across_mixed_bidi_configurations() {
        let cases: &[(&[(usize, bool)], bool)] = &[
            (&[(0, false), (1, false), (2, false)], false),
            (&[(2, true), (1, true), (0, true)], true),
            (&[(2, true), (1, true), (0, true)], false),
            (&[(0, false), (1, false), (2, false)], true),
            (&[(0, false), (1, false), (4, true), (3, true), (2, true)], false),
            (&[(4, true), (3, true), (1, false), (2, false), (0, true)], true),
            (&[(1, true), (0, true), (2, false), (4, true), (3, true)], false),
            (&[(4, true), (2, false), (3, false), (1, true), (0, true)], true),
        ];
        for &(letters, rtl) in cases {
            for holds_end in [true, false] {
                let mut r = row(letters);
                r.rtl = rtl;
                r.holds_end = holds_end;
                let expected_end = r.last().map_or(r.range.start, |c| c.range.end);
                let expected: Vec<(Pixels, usize)> = r
                    .cells
                    .iter()
                    .map(|c| c.range.start)
                    .chain(holds_end.then_some(expected_end))
                    .map(|idx| (r.x(idx), idx))
                    .collect();
                assert_eq!(r.stops(), expected, "rtl={rtl} holds_end={holds_end}");
                for left in [true, false] {
                    let side = |x: Pixels| if left { -x } else { x };
                    let expected_edge = expected
                        .iter()
                        .copied()
                        .max_by(|a, b| side(a.0).cmp(&side(b.0)))
                        .map_or(r.range.start, |(_, idx)| idx);
                    assert_eq!(
                        r.edge(left),
                        expected_edge,
                        "edge(left={left}) rtl={rtl} holds_end={holds_end}"
                    );
                }
            }
        }
    }

    #[test]
    fn long_mixed_row_moves_and_finds_edges_in_linear_time() {
        // 5,000 alternating LTR/RTL cells (worst case for run boundaries).
        let letters: Vec<(usize, bool)> = (0..5_000).map(|i| (i, i % 2 == 1)).collect();
        let r = row(&letters);
        let started = std::time::Instant::now();
        assert_eq!(r.edge(true), 0);
        assert_eq!(r.edge(false), 5_000);
        assert_eq!(r.stop_at(px(25_000.)), 2_500);
        assert_eq!(r.beside(2_500, false), Some(2_501));
        assert_eq!(r.beside(2_500, true), Some(2_499));
        assert!(
            started.elapsed() < std::time::Duration::from_millis(500),
            "took {:?}",
            started.elapsed()
        );
    }

    #[test]
    fn edge_preserves_max_by_tie_break_for_zero_width_outer_cells() {
        let cases = [
            // Zero-width leading cell in LTR row ties at x = 0 with the second cell.
            Row {
                range: 0..2,
                cells: vec![
                    Cell {
                        range: 0..1,
                        left: px(0.),
                        right: px(0.),
                        rtl: false,
                    },
                    Cell {
                        range: 1..2,
                        left: px(0.),
                        right: px(10.),
                        rtl: false,
                    },
                ],
                width: px(10.),
                rtl: false,
                holds_end: true,
            },
            // Single zero-width cell in LTR row.
            Row {
                range: 0..1,
                cells: vec![Cell {
                    range: 0..1,
                    left: px(0.),
                    right: px(0.),
                    rtl: false,
                }],
                width: px(0.),
                rtl: false,
                holds_end: true,
            },
            // Zero-width trailing (right-edge) cell in RTL row.
            Row {
                range: 0..2,
                cells: vec![
                    Cell {
                        range: 1..2,
                        left: px(0.),
                        right: px(10.),
                        rtl: true,
                    },
                    Cell {
                        range: 0..1,
                        left: px(10.),
                        right: px(10.),
                        rtl: true,
                    },
                ],
                width: px(10.),
                rtl: true,
                holds_end: true,
            },
            // Zero-width leading (left-edge) cell in RTL row.
            Row {
                range: 0..2,
                cells: vec![
                    Cell {
                        range: 1..2,
                        left: px(0.),
                        right: px(0.),
                        rtl: true,
                    },
                    Cell {
                        range: 0..1,
                        left: px(0.),
                        right: px(10.),
                        rtl: true,
                    },
                ],
                width: px(10.),
                rtl: true,
                holds_end: true,
            },
        ];
        for base in cases {
            for holds_end in [true, false] {
                let mut r = base.clone();
                r.holds_end = holds_end;
                let stops = r.stops();
                for left in [true, false] {
                    let side = |x: Pixels| if left { -x } else { x };
                    let expected = stops
                        .iter()
                        .copied()
                        .max_by(|a, b| side(a.0).cmp(&side(b.0)))
                        .map_or(r.range.start, |(_, idx)| idx);
                    assert_eq!(
                        r.edge(left),
                        expected,
                        "edge(left={left}) rtl={} holds_end={holds_end}",
                        r.rtl
                    );
                }
            }
        }
    }
}
