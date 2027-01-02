//! What is selected in a text of several paragraphs. The ends are places in the text, so they stay when a paragraph leaves
//! the page, and only the paragraphs in sight have to be drawn.
use std::{cell::RefCell, ops::Range, rc::Rc, time::Duration};

use gpui_kit::{
    AnyElement, App, AppContext as _, Bounds, ClipboardItem, Context, DispatchPhase, Entity, FocusHandle, Global,
    InteractiveElement, IntoElement, KeyBinding, ListAlignment, ListOffset, ListState, MouseButton, MouseDownEvent,
    MouseMoveEvent, MouseUpEvent, ParentElement, Pixels, Point, Render, ScrollHandle, SharedString, Styled, Task,
    WeakEntity, Window, actions, canvas, div, list, point, px,
};
use unicode_segmentation::UnicodeSegmentation as _;

use super::{Content, Paragraph, TextStyle, layout::Layout, paragraph::plain};

actions!(
    selectable_text,
    [
        Copy,
        SelectAll,
        SelectLeft,
        SelectRight,
        SelectUp,
        SelectDown,
        SelectWordLeft,
        SelectWordRight
    ]
);

const CONTEXT: &str = "SelectableText";

pub(super) fn bind_keys(cx: &mut App) {
    let mac = cx.platform_info().is_mac();
    let on = Some(CONTEXT);
    cx.bind_keys([
        KeyBinding::new(if mac { "cmd-c" } else { "ctrl-c" }, Copy, on),
        KeyBinding::new(if mac { "cmd-a" } else { "ctrl-a" }, SelectAll, on),
        KeyBinding::new("shift-left", SelectLeft, on),
        KeyBinding::new("shift-right", SelectRight, on),
        KeyBinding::new("shift-up", SelectUp, on),
        KeyBinding::new("shift-down", SelectDown, on),
        KeyBinding::new(
            if mac { "alt-shift-left" } else { "ctrl-shift-left" },
            SelectWordLeft,
            on,
        ),
        KeyBinding::new(
            if mac { "alt-shift-right" } else { "ctrl-shift-right" },
            SelectWordRight,
            on,
        ),
    ]);
}

/// One paragraph of a text that can be selected.
#[derive(Clone, Debug)]
pub struct Part {
    pub text: SharedString,
    /// What is copied between it and the one before.
    pub gap: &'static str,
}

/// What moves when the mouse drags a selection over the edge.
#[derive(Clone)]
pub enum Scroller {
    List(ListState),
    Area(ScrollHandle),
}

#[derive(Clone, Copy, PartialEq)]
enum ScrollPosition {
    List(ListOffset),
    Area { offset_y: Pixels, max_y: Pixels },
}

impl Scroller {
    fn sight(&self) -> Bounds<Pixels> {
        match self {
            Self::List(list) => list.viewport_bounds(),
            Self::Area(area) => area.bounds(),
        }
    }

    fn position(&self) -> ScrollPosition {
        match self {
            Self::List(list) => ScrollPosition::List(list.logical_scroll_top()),
            Self::Area(area) => ScrollPosition::Area {
                offset_y: area.offset().y,
                max_y: area.max_offset().y,
            },
        }
    }

    fn can_move(&self, distance: Pixels) -> bool {
        match self {
            Self::List(list) => {
                !(distance < px(0.) && list.logical_scroll_top() == ListOffset::default())
                    && !(distance > px(0.) && list.is_scrolled_to_end() == Some(true))
            }
            Self::Area(area) => {
                let offset = area.offset();
                let y = (offset.y - distance).clamp(-area.max_offset().y, px(0.));
                y != offset.y
            }
        }
    }

    /// Scrolls by `distance` and returns whether the scroll offset could advance.
    fn move_by(&self, distance: Pixels) -> bool {
        if !self.can_move(distance) {
            return false;
        }
        match self {
            Self::List(list) => list.scroll_by(distance),
            Self::Area(area) => {
                let offset = area.offset();
                let y = (offset.y - distance).clamp(-area.max_offset().y, px(0.));
                area.set_offset(point(offset.x, y));
            }
        }
        true
    }
}

/// A paragraph and a byte in it.
type Place = (usize, usize);

/// What one click, two or three select.
#[derive(Clone, Copy, PartialEq)]
enum Unit {
    Letter,
    Word,
    Paragraph,
}

struct Drag {
    unit: Unit,
    /// What the first click selected. It stays selected.
    first: Range<Place>,
    at: Point<Pixels>,
}

/// A paragraph that stands on the screen.
struct Drawn {
    number: usize,
    bounds: Bounds<Pixels>,
    layout: Rc<Layout>,
}

pub struct TextSelection {
    pub focus: FocusHandle,
    parts: Vec<Part>,
    /// Where the selection began, and the end that moves.
    from: Place,
    to: Place,
    drag: Option<Drag>,
    drawn: RefCell<Vec<Drawn>>,
    scroller: Option<Scroller>,
    /// Optional mapping from part index to `ListState` item index when multiple parts share one list item.
    item_of: Option<Vec<usize>>,
    /// Where Up and Down aim, also after a short line.
    column: Option<Pixels>,
    scrolling: Option<Task<()>>,
    /// `(down, position)` when edge-drag scrolling stopped at a bound so jiggling past the edge stays idle.
    clamped: Option<(bool, ScrollPosition)>,
}

/// The text that has the selection. Another one that is pressed takes it away.
#[derive(Default)]
struct Selected(Option<WeakEntity<TextSelection>>);

impl Global for Selected {}

impl TextSelection {
    pub fn new(parts: Vec<Part>, scroller: Option<Scroller>, cx: &mut Context<Self>) -> Self {
        Self {
            focus: cx.focus_handle(),
            parts,
            from: (0, 0),
            to: (0, 0),
            drag: None,
            drawn: RefCell::default(),
            scroller,
            item_of: None,
            column: None,
            scrolling: None,
            clamped: None,
        }
    }

    /// What a selection moves that is dragged over the edge.
    pub fn scroll_with(&mut self, scroller: Scroller) {
        self.scroller = Some(scroller);
        self.clamped = None;
    }

    /// Maps each part index to its `ListState` item index when multiple parts live inside one list row.
    pub fn set_part_items(&mut self, items: Option<Vec<usize>>) {
        self.item_of = items;
    }

    /// Shows another text. What was selected in the old one is gone.
    pub fn set_parts(&mut self, parts: Vec<Part>, cx: &mut Context<Self>) {
        self.update_parts(parts, false, cx);
    }

    /// Updates parts, optionally preserving the current selection if the selected slices are unchanged.
    pub fn update_parts(&mut self, parts: Vec<Part>, preserve_selection: bool, cx: &mut Context<Self>) {
        let keep = preserve_selection && self.selection_still_matches(&parts);
        self.parts = parts;
        self.drawn.borrow_mut().clear();
        if !keep {
            (self.from, self.to, self.drag, self.scrolling, self.clamped) = ((0, 0), (0, 0), None, None, None);
        }
        cx.notify();
    }

    fn selection_still_matches(&self, new_parts: &[Part]) -> bool {
        let (from, to) = (self.from.min(self.to), self.from.max(self.to));
        if from == to || to.0 >= new_parts.len() {
            return false;
        }
        for number in from.0..=to.0 {
            let (Some(old), Some(new)) = (self.parts.get(number), new_parts.get(number)) else {
                return false;
            };
            if number > from.0 && old.gap != new.gap {
                return false;
            }
            let same = if from.0 == to.0 {
                let slice = old.text.get(from.1..to.1);
                slice.is_some() && slice == new.text.get(from.1..to.1)
            } else if number == from.0 {
                let suffix = old.text.get(from.1..);
                suffix.is_some() && suffix == new.text.get(from.1..)
            } else if number == to.0 {
                let prefix = old.text.get(..to.1);
                prefix.is_some() && prefix == new.text.get(..to.1)
            } else {
                old.text == new.text
            };
            if !same {
                return false;
            }
        }
        true
    }

    pub(super) fn drew(&self, number: usize, bounds: Bounds<Pixels>, layout: Rc<Layout>) {
        self.drawn.borrow_mut().push(Drawn { number, bounds, layout });
    }

    fn text(&self, number: usize) -> &str {
        self.parts.get(number).map_or("", |part| &part.text)
    }

    /// What is selected in this paragraph.
    pub(super) fn range_in(&self, number: usize) -> Option<Range<usize>> {
        let (from, to) = (self.from.min(self.to), self.from.max(self.to));
        if from == to || !(from.0..=to.0).contains(&number) {
            return None;
        }
        let start = if number == from.0 { from.1 } else { 0 };
        Some(start..if number == to.0 { to.1 } else { self.text(number).len() })
    }

    pub fn selected_text(&self) -> String {
        let mut text = String::new();
        for (number, part) in self.parts.iter().enumerate() {
            let Some(words) = self.range_in(number).and_then(|range| part.text.get(range)) else {
                continue;
            };
            if !text.is_empty() {
                text.push_str(part.gap);
            }
            text.push_str(&plain(words));
        }
        text
    }

    pub fn clear(&mut self, cx: &mut Context<Self>) {
        (self.drag, self.scrolling, self.clamped) = (None, None, None);
        self.select(self.to, self.to, cx);
    }

    fn select(&mut self, from: Place, to: Place, cx: &mut Context<Self>) {
        // Each redraw costs, so a mouse that moves inside one letter causes none.
        if (self.from, self.to) != (from, to) {
            (self.from, self.to) = (from, to);
            cx.notify();
        }
    }

    /// The place closest to this point, in the paragraph that is closest. A word is meant by the letter under the point.
    fn place(&self, at: Point<Pixels>, unit: Unit) -> Option<Place> {
        let away = |low: Pixels, high: Pixels, at: Pixels| (low - at).max(at - high).max(px(0.));
        let drawn = self.drawn.borrow();
        let closest = drawn.iter().min_by_key(|drawn| {
            let bounds = drawn.bounds;
            (
                away(bounds.top(), bounds.bottom(), at.y),
                away(bounds.left(), bounds.right(), at.x),
            )
        })?;
        let (layout, room, at) = (&closest.layout, closest.bounds.size.width, at - closest.bounds.origin);
        let index = if unit == Unit::Letter {
            layout.index_at(at, room)
        } else {
            layout.letter_at(at, room)
        };
        Some((closest.number, index))
    }

    fn around(&self, place: Place, unit: Unit) -> Range<Place> {
        let text = self.text(place.0);
        let range = match unit {
            Unit::Letter => place.1..place.1,
            Unit::Paragraph => 0..text.len(),
            Unit::Word => word_at(text, place.1),
        };
        (place.0, range.start)..(place.0, range.end)
    }

    fn press(&mut self, event: &MouseDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        let this = cx.weak_entity();
        let other = cx.default_global::<Selected>().0.clone();
        if other.as_ref() != Some(&this) {
            // Gone when its text is no longer shown.
            other.and_then(|other| other.update(cx, |other, cx| other.clear(cx)).ok());
            cx.set_global(Selected(Some(this)));
        }
        self.focus.focus(window, cx);
        let unit = match event.click_count {
            0 | 1 => Unit::Letter,
            2 => Unit::Word,
            _ => Unit::Paragraph,
        };
        let Some(place) = self.place(event.position, unit) else {
            return;
        };
        self.column = None;
        let first = if event.modifiers.shift {
            self.from..self.from
        } else {
            self.around(place, unit)
        };
        self.drag = Some(Drag {
            unit,
            first,
            at: event.position,
        });
        self.drag_to(event.position, cx);
    }

    fn drag_to(&mut self, at: Point<Pixels>, cx: &mut Context<Self>) {
        let Some(drag) = &mut self.drag else { return };
        drag.at = at;
        let (first, unit) = (drag.first.clone(), drag.unit);
        let Some(place) = self.place(at, unit) else { return };
        let here = self.around(place, unit);
        if here.start < first.start {
            self.select(first.end, here.start, cx);
        } else {
            self.select(first.start, here.end.max(first.end), cx);
        }
    }

    /// How far the text moves at each step while the mouse holds a selection over the edge: the further out, the faster.
    fn pull(&self) -> Option<Pixels> {
        let (drag, sight) = (self.drag.as_ref()?, self.scroller.as_ref()?.sight());
        let out = (drag.at.y - sight.bottom()).max(px(0.)) + (drag.at.y - sight.top()).min(px(0.));
        (out != px(0.)).then(|| (out / 2.).clamp(px(-60.), px(60.)))
    }

    /// Moves the text for as long as the mouse is over the edge and scrolling can advance, and no longer.
    fn scroll_while_out(&mut self, cx: &mut Context<Self>) {
        let Some(distance) = self.pull() else {
            self.clamped = None;
            return;
        };
        if self.scrolling.is_some() {
            return;
        }
        let Some(scroller) = self.scroller.as_ref() else {
            return;
        };
        let down = distance > px(0.);
        let pos = scroller.position();
        if self.clamped == Some((down, pos)) || !scroller.can_move(distance) {
            self.clamped = Some((down, pos));
            return;
        }
        self.clamped = None;
        self.scrolling = Some(cx.spawn(async move |this, cx| {
            let mut prev_tick: Option<(bool, ScrollPosition)> = None;
            loop {
                cx.background_executor().timer(Duration::from_millis(33)).await;
                let goes_on = this.update(cx, |this, cx| {
                    let (Some(distance), Some(scroller)) = (this.pull(), this.scroller.clone()) else {
                        (this.scrolling, this.clamped) = (None, None);
                        return false;
                    };
                    let down = distance > px(0.);
                    let pos = scroller.position();
                    if prev_tick == Some((down, pos)) {
                        this.clamped = Some((down, pos));
                        this.scrolling = None;
                        return false;
                    }
                    prev_tick = Some((down, pos));
                    if !scroller.move_by(distance) {
                        this.clamped = Some((down, scroller.position()));
                        this.scrolling = None;
                        return false;
                    }
                    if let Some(at) = this.drag.as_ref().map(|drag| drag.at) {
                        this.drag_to(at, cx);
                    }
                    cx.notify();
                    true
                });
                if !goes_on.unwrap_or(false) {
                    break;
                }
            }
        }));
    }

    /// The place after or before this one, a letter or a word away, by the order of the text.
    fn next(&self, (number, index): Place, forward: bool, word: bool) -> Place {
        let text = self.text(number);
        let found = if word {
            next_word(text, index, forward)
        } else {
            next_letter(text, index, forward)
        };
        match found {
            Some(index) => (number, index),
            None if forward && number + 1 < self.parts.len() => (number + 1, 0),
            None if !forward && number > 0 => (number - 1, self.text(number - 1).len()),
            None => (number, index),
        }
    }

    fn extend(&mut self, to: Place, cx: &mut Context<Self>) {
        if let Some(Scroller::List(list)) = &self.scroller {
            let item = self
                .item_of
                .as_ref()
                .and_then(|map| map.get(to.0).copied())
                .unwrap_or(to.0);
            list.scroll_to_reveal_item(item);
        }
        self.select(self.from, to, cx);
    }

    /// Left and Right go the way they point. At the end of a paragraph they go on in the next one.
    fn extend_beside(&mut self, left: bool, word: bool, cx: &mut Context<Self>) {
        self.column = None;
        let (number, index) = self.to;
        let drawn = self.drawn.borrow();
        let layout = drawn
            .iter()
            .find(|drawn| drawn.number == number)
            .map(|drawn| drawn.layout.clone());
        drop(drawn);
        let rtl = layout
            .as_ref()
            .and_then(|layout| layout.rows.get(layout.row_of(index)))
            .is_some_and(|row| row.rtl);
        let beside = layout.filter(|_| !word).and_then(|layout| layout.beside(index, left));
        let to = beside.map_or_else(|| self.next(self.to, left == rtl, word), |index| (number, index));
        self.extend(to, cx);
    }

    /// Up and Down, which stay in their column. A paragraph out of sight has no lines: there they go to its end.
    fn extend_over(&mut self, down: bool, cx: &mut Context<Self>) {
        let (number, index) = self.to;
        let next = if down {
            Some(number + 1).filter(|next| *next < self.parts.len())
        } else {
            number.checked_sub(1)
        };
        let drawn = self.drawn.borrow();
        let find = |number| drawn.iter().find(|drawn| drawn.number == number);
        let mut column = self.column;
        let inside = find(number).and_then(|here| {
            let room = here.bounds.size.width;
            let x = *column.get_or_insert_with(|| here.bounds.left() + here.layout.caret(index, room).x);
            here.layout.over(index, down, x - here.bounds.left(), room)
        });
        let to = match (inside, next) {
            (Some(index), _) => (number, index),
            (None, Some(next)) => {
                let index = find(next).zip(column).map(|(there, x)| {
                    let y = if down {
                        px(0.)
                    } else {
                        there.bounds.size.height - px(1.)
                    };
                    there
                        .layout
                        .index_at(point(x - there.bounds.left(), y), there.bounds.size.width)
                });
                (next, index.unwrap_or(if down { 0 } else { self.text(next).len() }))
            }
            (None, None) => (number, if down { self.text(number).len() } else { 0 }),
        };
        drop(drawn);
        self.column = column;
        self.extend(to, cx);
    }

    /// Puts the mouse and the keys of a selection on the element that holds its text.
    pub fn area<E: InteractiveElement + ParentElement>(this: &Entity<Self>, element: E, cx: &App) -> E {
        let act = |f: fn(&mut Self, &mut Context<Self>)| {
            let this = this.clone();
            move |cx: &mut App| this.update(cx, f)
        };
        macro_rules! on {
            ($element:expr, $($action:ident => $f:expr),* $(,)?) => {
                $element$(.on_action({ let act = act($f); move |_: &$action, _, cx| act(cx) }))*
            };
        }
        let pressed = this.clone();
        let watched = this.clone();
        let element = element
            .key_context(CONTEXT)
            .track_focus(&this.read(cx).focus)
            .on_mouse_down(MouseButton::Left, move |event, window, cx| {
                pressed.update(cx, |this, cx| this.press(event, window, cx))
            })
            .child(
                // In front of the paragraphs, which then say anew where they stand.
                canvas(
                    {
                        let this = this.clone();
                        move |_, _, cx| this.read(cx).drawn.borrow_mut().clear()
                    },
                    move |_, (), window, _| watch_the_mouse(&watched, window),
                )
                .absolute()
                .size_0(),
            );
        on!(element,
            Copy => |this, cx| {
                let text = this.selected_text();
                if text.is_empty() {
                    cx.propagate();
                } else {
                    cx.write_to_clipboard(ClipboardItem::new_string(text));
                }
            },
            SelectAll => |this, cx| {
                let last = this.parts.len().saturating_sub(1);
                this.select((0, 0), (last, this.text(last).len()), cx);
            },
            SelectLeft => |this, cx| this.extend_beside(true, false, cx),
            SelectRight => |this, cx| this.extend_beside(false, false, cx),
            SelectWordLeft => |this, cx| this.extend_beside(true, true, cx),
            SelectWordRight => |this, cx| this.extend_beside(false, true, cx),
            SelectUp => |this, cx| this.extend_over(false, cx),
            SelectDown => |this, cx| this.extend_over(true, cx),
        )
    }
}

#[cfg(test)]
impl TextSelection {
    pub(super) fn point_of(&self, number: usize, index: usize) -> Option<Point<Pixels>> {
        let drawn = self.drawn.borrow();
        let here = drawn.iter().find(|drawn| drawn.number == number)?;
        Some(here.bounds.origin + here.layout.caret(index, here.bounds.size.width))
    }

    pub(crate) fn middle_of(&self, number: usize, index: usize) -> Option<Point<Pixels>> {
        let drawn = self.drawn.borrow();
        let here = drawn.iter().find(|drawn| drawn.number == number)?;
        let bands = here.layout.bands(&(index..index + 1), here.bounds.size.width);
        Some(here.bounds.origin + bands.first()?.center())
    }

    pub(super) fn end(&self) -> (usize, usize) {
        self.to
    }

    pub(crate) fn drawn_count(&self) -> usize {
        self.drawn.borrow().len()
    }

    pub(super) fn is_scrolling(&self) -> bool {
        self.scrolling.is_some()
    }
}

/// Follows the mouse everywhere, also outside of the text, for as long as its button is down.
fn watch_the_mouse(selection: &Entity<TextSelection>, window: &mut Window) {
    let this = selection.clone();
    window.on_mouse_event(move |event: &MouseMoveEvent, phase, _, cx| {
        if phase != DispatchPhase::Capture || this.read(cx).drag.is_none() {
            return;
        }
        this.update(cx, |this, cx| {
            if event.pressed_button == Some(MouseButton::Left) {
                this.drag_to(event.position, cx);
                this.scroll_while_out(cx);
            } else {
                // The button was let go outside of the window.
                (this.drag, this.scrolling, this.clamped) = (None, None, None);
            }
        });
    });
    let this = selection.clone();
    window.on_mouse_event(move |_: &MouseUpEvent, phase, _, cx| {
        if phase == DispatchPhase::Capture && this.read(cx).drag.is_some() {
            this.update(cx, |this, _| {
                (this.drag, this.scrolling, this.clamped) = (None, None, None);
            });
        }
    });
}

/// The word at this place, or the signs or spaces between two words.
pub(super) fn word_at(text: &str, index: usize) -> Range<usize> {
    let words = text.split_word_bound_indices().map(|(at, word)| at..at + word.len());
    // Behind the last letter of a line the word in front is meant.
    let mut words = words.skip_while(|word| word.end <= index && word.end < text.len());
    words.next().unwrap_or(0..0)
}

pub(super) fn next_letter(text: &str, index: usize, forward: bool) -> Option<usize> {
    if forward {
        text.get(index..)?
            .graphemes(true)
            .next()
            .map(|letter| index + letter.len())
    } else {
        text.get(..index)?
            .graphemes(true)
            .next_back()
            .map(|letter| index - letter.len())
    }
}

/// The end of the next word, or the start of the one before.
pub(super) fn next_word(text: &str, index: usize, forward: bool) -> Option<usize> {
    let mut words = text.unicode_word_indices();
    if forward {
        let end = words.map(|(at, word)| at + word.len()).find(|end| *end > index);
        end.or((index < text.len()).then_some(text.len()))
    } else {
        let start = words.by_ref().map(|(at, _)| at).take_while(|at| *at < index).last();
        start.or((index > 0).then_some(0))
    }
}

/// Draws what belongs to one paragraph: its number, and the paragraph.
type DrawRow = Rc<dyn Fn(usize, Paragraph, &mut Window, &mut App) -> AnyElement>;

/// A text whose paragraphs are selected and copied together: a transcript, or with a single paragraph a title.
pub struct SelectableText {
    pub selection: Entity<TextSelection>,
    pub(super) contents: Rc<[Rc<Content>]>,
    style: Rc<dyn Fn(&App) -> TextStyle>,
    row: DrawRow,
    list: Option<ListState>,
}

fn parts_of(contents: &[Rc<Content>]) -> Vec<Part> {
    let part = |content: &Rc<Content>| Part {
        text: content.text.clone(),
        gap: "\n\n",
    };
    contents.iter().map(part).collect()
}

impl SelectableText {
    /// The style is asked for at every drawing, because it changes with the look.
    pub fn new(contents: Vec<Content>, style: impl Fn(&App) -> TextStyle + 'static, cx: &mut Context<Self>) -> Self {
        let contents: Rc<[_]> = contents.into_iter().map(Rc::new).collect();
        Self {
            selection: cx.new(|cx| TextSelection::new(parts_of(&contents), None, cx)),
            contents,
            style: Rc::new(style),
            row: Rc::new(|_, paragraph, _, _| paragraph.into_any_element()),
            list: None,
        }
    }

    /// Fills its place, scrolls, and draws only what is in sight.
    pub fn scrolling(mut self, cx: &mut Context<Self>) -> Self {
        let list = ListState::new(self.contents.len(), ListAlignment::Top, px(300.));
        self.selection
            .update(cx, |selection, _| selection.scroll_with(Scroller::List(list.clone())));
        self.list = Some(list);
        self
    }

    /// What stands around a paragraph, such as its time and its speaker.
    pub fn row(mut self, draw: impl Fn(usize, Paragraph, &mut Window, &mut App) -> AnyElement + 'static) -> Self {
        self.row = Rc::new(draw);
        self
    }

    pub fn list(&self) -> Option<&ListState> {
        self.list.as_ref()
    }

    pub fn set_contents(&mut self, contents: Vec<Content>, cx: &mut Context<Self>) {
        self.contents = contents.into_iter().map(Rc::new).collect();
        if let Some(list) = &self.list {
            list.reset(self.contents.len());
        }
        self.selection
            .update(cx, |selection, cx| selection.set_parts(parts_of(&self.contents), cx));
        cx.notify();
    }
}

impl Render for SelectableText {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let (contents, selection, row) = (self.contents.clone(), self.selection.clone(), self.row.clone());
        let style = (self.style)(cx);
        let draw = move |number: usize, window: &mut Window, cx: &mut App| match contents.get(number) {
            Some(content) => row(
                number,
                Paragraph::new(content.clone(), style).part(&selection, number),
                window,
                cx,
            ),
            None => div().into_any_element(),
        };
        let area = TextSelection::area(&self.selection, div().id("text").w_full(), cx);
        match &self.list {
            Some(state) => area.h_full().child(list(state.clone(), draw).size_full()),
            None => area.children(
                (0..self.contents.len())
                    .map(|number| draw(number, window, cx))
                    .collect::<Vec<_>>(),
            ),
        }
    }
}
