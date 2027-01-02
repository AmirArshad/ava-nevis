//! A field to write in, with one line or several. The Kit's own field puts the caret right, but it cannot set many lines to
//! the right edge, its arrow keys go by the order of the letters, and a line that wraps starts in the direction of its
//! first word. This one draws with the same lines as every other text of the app.
use std::{cell::RefCell, ops::Range, rc::Rc, time::Duration};

use gpui_kit::{
    App, Bounds, ClipboardItem, Context, CursorStyle, Element, ElementId, ElementInputHandler, Entity,
    EntityInputHandler, EventEmitter, FocusHandle, Focusable, GlobalElementId, Hsla, InspectorElementId, IntoElement,
    KeyBinding, LayoutId, MouseButton, MouseDownEvent, MouseMoveEvent, Pixels, Point, Render, Role, SharedString,
    Style, Subscription, Task, UTF16Selection, Window, actions, base::UndoHistory, div, fill, point, prelude::*, px,
    relative, size,
};

use super::{
    Content, TextStyle,
    layout::{Layout, LayoutKey, starts_rtl},
    selection::{next_letter, next_word, word_at},
};
use crate::theme::Theme;
use unicode_segmentation::UnicodeSegmentation as _;

actions!(
    text_field,
    [
        Backspace,
        Delete,
        DeleteWordBack,
        DeleteWordOn,
        Left,
        Right,
        Up,
        Down,
        WordLeft,
        WordRight,
        LineLeft,
        LineRight,
        Home,
        End,
        Start,
        Finish,
        SelectLeft,
        SelectRight,
        SelectUp,
        SelectDown,
        SelectWordLeft,
        SelectWordRight,
        SelectLineLeft,
        SelectLineRight,
        SelectHome,
        SelectEnd,
        SelectStart,
        SelectFinish,
        SelectAll,
        Copy,
        Cut,
        Paste,
        Undo,
        Redo,
        Enter,
        NewLine,
        ShowCharacters,
    ]
);

const CONTEXT: &str = "TextField";
const CARET: Pixels = px(1.5);
const BLINK: Duration = Duration::from_millis(500);
/// A caret that blinks for ever redraws the window for ever, and that holds about 115 MB on the Mac.
const BLINKS: u32 = 20;
const MAX_UNDOS: usize = 500;

pub(super) fn bind_keys(cx: &mut App) {
    let mac = cx.platform_info().is_mac();
    let on = Some(CONTEXT);
    let by = |on_mac: &'static str, elsewhere: &'static str| if mac { on_mac } else { elsewhere };
    cx.bind_keys([
        KeyBinding::new("backspace", Backspace, on),
        KeyBinding::new("shift-backspace", Backspace, on),
        KeyBinding::new("delete", Delete, on),
        KeyBinding::new(by("alt-backspace", "ctrl-backspace"), DeleteWordBack, on),
        KeyBinding::new(by("alt-delete", "ctrl-delete"), DeleteWordOn, on),
        KeyBinding::new("left", Left, on),
        KeyBinding::new("right", Right, on),
        KeyBinding::new("up", Up, on),
        KeyBinding::new("down", Down, on),
        KeyBinding::new(by("alt-left", "ctrl-left"), WordLeft, on),
        KeyBinding::new(by("alt-right", "ctrl-right"), WordRight, on),
        KeyBinding::new("home", Home, on),
        KeyBinding::new("end", End, on),
        KeyBinding::new("shift-left", SelectLeft, on),
        KeyBinding::new("shift-right", SelectRight, on),
        KeyBinding::new("shift-up", SelectUp, on),
        KeyBinding::new("shift-down", SelectDown, on),
        KeyBinding::new(by("alt-shift-left", "ctrl-shift-left"), SelectWordLeft, on),
        KeyBinding::new(by("alt-shift-right", "ctrl-shift-right"), SelectWordRight, on),
        KeyBinding::new("shift-home", SelectHome, on),
        KeyBinding::new("shift-end", SelectEnd, on),
        KeyBinding::new(by("cmd-a", "ctrl-a"), SelectAll, on),
        KeyBinding::new(by("cmd-c", "ctrl-c"), Copy, on),
        KeyBinding::new(by("cmd-x", "ctrl-x"), Cut, on),
        KeyBinding::new(by("cmd-v", "ctrl-v"), Paste, on),
        KeyBinding::new(by("cmd-z", "ctrl-z"), Undo, on),
        KeyBinding::new(by("cmd-shift-z", "ctrl-shift-z"), Redo, on),
        KeyBinding::new("enter", Enter, on),
        KeyBinding::new("shift-enter", NewLine, on),
    ]);
    if mac {
        cx.bind_keys([
            KeyBinding::new("cmd-left", LineLeft, on),
            KeyBinding::new("cmd-right", LineRight, on),
            KeyBinding::new("cmd-up", Start, on),
            KeyBinding::new("cmd-down", Finish, on),
            KeyBinding::new("cmd-shift-left", SelectLineLeft, on),
            KeyBinding::new("cmd-shift-right", SelectLineRight, on),
            KeyBinding::new("cmd-shift-up", SelectStart, on),
            KeyBinding::new("cmd-shift-down", SelectFinish, on),
            KeyBinding::new("ctrl-cmd-space", ShowCharacters, on),
        ]);
    } else {
        cx.bind_keys([
            KeyBinding::new("ctrl-home", Start, on),
            KeyBinding::new("ctrl-end", Finish, on),
            KeyBinding::new("ctrl-shift-home", SelectStart, on),
            KeyBinding::new("ctrl-shift-end", SelectFinish, on),
            KeyBinding::new("ctrl-y", Redo, on),
            KeyBinding::new("ctrl-insert", Copy, on),
            KeyBinding::new("shift-insert", Paste, on),
            KeyBinding::new("shift-delete", Cut, on),
        ]);
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FieldEvent {
    Changed,
    /// Enter, where it does not write a new line.
    Entered,
}

/// One change, which can be taken back and made again.
#[derive(Clone)]
struct Change {
    at: usize,
    removed: String,
    added: String,
    /// What was selected before it.
    selected: Range<usize>,
}

pub struct TextField {
    focus: FocusHandle,
    text: SharedString,
    placeholder: SharedString,
    label: SharedString,
    style: Rc<dyn Fn(&App) -> TextStyle>,
    /// The most lines that it grows to. With one, a long text moves sideways.
    lines: usize,
    enter_writes_line: bool,
    pub(super) selected: Range<usize>,
    /// Whether the caret is at the start of what is selected.
    reversed: bool,
    unfinished: Option<Range<usize>>,
    column: Option<Pixels>,
    /// How far the text is moved so that the caret is in sight.
    moved: Point<Pixels>,
    follow: bool,
    pub(super) drawn: Option<(Rc<Layout>, Bounds<Pixels>)>,
    cached_layout: RefCell<Option<(LayoutKey, Rc<Layout>)>>,
    cached_empty: RefCell<Option<(LayoutKey, Rc<Layout>)>>,
    dragging: Option<Range<usize>>,
    undo: UndoHistory<Change>,
    /// Whether the next letter belongs to the last change, so that a word is taken back at once.
    typing: bool,
    pub(super) caret_shown: bool,
    blinking: Option<Task<()>>,
    watched: Option<[Subscription; 2]>,
}

impl EventEmitter<FieldEvent> for TextField {}

impl TextField {
    /// `label` is what a screen reader says.
    pub fn new(
        label: impl Into<SharedString>,
        style: impl Fn(&App) -> TextStyle + 'static,
        cx: &mut Context<Self>,
    ) -> Self {
        Self {
            focus: cx.focus_handle().tab_stop(true),
            text: SharedString::default(),
            placeholder: SharedString::default(),
            label: label.into(),
            style: Rc::new(style),
            lines: 1,
            enter_writes_line: false,
            selected: 0..0,
            reversed: false,
            unfinished: None,
            column: None,
            moved: Point::default(),
            follow: false,
            drawn: None,
            cached_layout: RefCell::new(None),
            cached_empty: RefCell::new(None),
            dragging: None,
            undo: UndoHistory::new().max_undos(MAX_UNDOS),
            typing: false,
            caret_shown: true,
            blinking: None,
            watched: None,
        }
    }

    pub fn placeholder(mut self, placeholder: impl Into<SharedString>) -> Self {
        self.placeholder = placeholder.into();
        self
    }

    /// Grows with its text up to this many lines and then scrolls. Shift+Enter writes a new line.
    pub fn lines(mut self, most: usize) -> Self {
        self.lines = most.max(1);
        self
    }

    /// Enter writes a new line too, as in a list of words.
    pub fn enter_writes_line(mut self) -> Self {
        self.enter_writes_line = true;
        self
    }

    pub fn text(&self) -> &SharedString {
        &self.text
    }

    /// Puts another text in, without a step back to the old one.
    pub fn set_text(&mut self, text: impl Into<SharedString>, cx: &mut Context<Self>) {
        self.text = self.fitting(&text.into()).into();
        let end = self.text.len();
        (self.selected, self.reversed, self.unfinished) = (end..end, false, None);
        self.undo.clear();
        self.follow = true;
        cx.notify();
    }

    /// What this field can hold of a text.
    fn fitting(&self, text: &str) -> String {
        let text = text.replace("\r\n", "\n").replace('\r', "\n");
        if self.lines == 1 { text.replace('\n', " ") } else { text }
    }

    pub(super) fn caret(&self) -> usize {
        if self.reversed {
            self.selected.start
        } else {
            self.selected.end
        }
    }

    /// Shows the caret, and lets it blink for a while.
    fn wake(&mut self, cx: &mut Context<Self>) {
        self.caret_shown = true;
        self.blinking = Some(cx.spawn(async move |this, cx| {
            for _ in 0..BLINKS {
                cx.background_executor().timer(BLINK).await;
                let blink = |this: &mut Self, cx: &mut Context<Self>| {
                    this.caret_shown = !this.caret_shown;
                    cx.notify();
                };
                if this.update(cx, blink).is_err() {
                    break;
                }
            }
        }));
        cx.notify();
    }

    pub(super) fn put_caret(&mut self, to: usize, selecting: bool, window: &Window, cx: &mut Context<Self>) {
        let fixed = if self.reversed {
            self.selected.end
        } else {
            self.selected.start
        };
        // What is drawn can be older than the text.
        let to = self.text.floor_char_boundary(to);
        let fixed = if selecting { fixed } else { to };
        (self.selected, self.reversed) = (fixed.min(to)..fixed.max(to), to < fixed);
        (self.follow, self.typing) = (true, false);
        window.notify_text_selection_changed(&self.focus);
        self.wake(cx);
    }

    fn go(&mut self, to: usize, selecting: bool, window: &Window, cx: &mut Context<Self>) {
        self.column = None;
        self.put_caret(to, selecting, window, cx);
    }

    /// Left and Right, the way they point.
    fn go_beside(&mut self, left: bool, selecting: bool, window: &Window, cx: &mut Context<Self>) {
        let Some((layout, _)) = self.drawn.clone() else { return };
        let to = if selecting || self.selected.is_empty() {
            layout.beside(self.caret(), left).unwrap_or(self.caret())
        } else {
            // What was selected is left at the side to which the key points.
            let (start, end) = (self.selected.start, self.selected.end);
            let (first, last) = (layout.caret(start, px(0.)), layout.caret(end, px(0.)));
            let start_is_left = if first.y == last.y {
                first.x < last.x
            } else {
                !self.is_rtl_at(start)
            };
            if start_is_left == left { start } else { end }
        };
        self.go(to, selecting, window, cx);
    }

    fn line_at(&self, index: usize) -> Range<usize> {
        let start = self.text[..index].rfind('\n').map_or(0, |at| at + 1);
        start..self.text[index..].find('\n').map_or(self.text.len(), |at| index + at)
    }

    fn is_rtl_at(&self, index: usize) -> bool {
        starts_rtl(&self.text[self.line_at(index)])
    }

    fn go_word(&mut self, left: bool, selecting: bool, window: &Window, cx: &mut Context<Self>) {
        let forward = left == self.is_rtl_at(self.caret());
        let to = next_word(&self.text, self.caret(), forward).unwrap_or(self.caret());
        self.go(to, selecting, window, cx);
    }

    fn go_edge(&mut self, left: bool, selecting: bool, window: &Window, cx: &mut Context<Self>) {
        let to = self
            .drawn
            .as_ref()
            .map_or(0, |(layout, _)| layout.edge(self.caret(), left));
        self.go(to, selecting, window, cx);
    }

    /// The start or end of the line, which are on the other side in a right-to-left one.
    fn go_end(&mut self, end: bool, selecting: bool, window: &Window, cx: &mut Context<Self>) {
        self.go_edge(end == self.is_rtl_at(self.caret()), selecting, window, cx);
    }

    fn go_over(&mut self, down: bool, selecting: bool, window: &Window, cx: &mut Context<Self>) {
        if self.lines == 1 {
            // For a list below the field, such as the results of a search.
            return cx.propagate();
        }
        let Some((layout, bounds)) = self.drawn.clone() else {
            return;
        };
        let room = bounds.size.width;
        let x = self.column.unwrap_or_else(|| layout.caret(self.caret(), room).x);
        self.column = Some(x);
        let to = layout
            .over(self.caret(), down, x, room)
            .unwrap_or(if down { self.text.len() } else { 0 });
        self.put_caret(to, selecting, window, cx);
    }

    fn replace(&mut self, range: Range<usize>, new: &str, window: &Window, cx: &mut Context<Self>) {
        let new = self.fitting(new);
        let change = Change {
            at: range.start,
            removed: self.text[range.clone()].to_owned(),
            added: new,
            selected: self.selected.clone(),
        };
        // Letters in a row are one change until the next word begins, and so is all that an input method tries.
        let letter = change.added.graphemes(true).count() == 1;
        let starts_word =
            self.text[..range.start].ends_with(char::is_whitespace) && !change.added.starts_with(char::is_whitespace);
        if self.unfinished.is_some() || (self.typing && letter && range.is_empty() && !starts_word) {
            self.undo.start_grouping();
        }
        self.undo.push(change.clone());
        self.undo.end_grouping();
        self.apply(change.at, change.removed.len(), &change.added);
        self.changed(window, cx);
        self.typing = letter;
    }

    fn apply(&mut self, at: usize, removed: usize, added: &str) {
        self.text = [&self.text[..at], added, &self.text[at + removed..]].concat().into();
        let end = at + added.len();
        (self.selected, self.reversed) = (end..end, false);
    }

    fn changed(&mut self, window: &Window, cx: &mut Context<Self>) {
        (self.column, self.follow, self.typing) = (None, true, false);
        window.notify_text_input_changed(&self.focus);
        cx.emit(FieldEvent::Changed);
        self.wake(cx);
    }

    fn take_back(&mut self, window: &Window, cx: &mut Context<Self>) {
        let Some(changes) = self.undo.undo() else { return };
        for change in changes {
            self.apply(change.at, change.added.len(), &change.removed);
            self.selected = change.selected;
        }
        self.unfinished = None;
        self.changed(window, cx);
    }

    fn make_again(&mut self, window: &Window, cx: &mut Context<Self>) {
        let Some(changes) = self.undo.redo() else { return };
        for change in changes {
            self.apply(change.at, change.removed.len(), &change.added);
        }
        self.unfinished = None;
        self.changed(window, cx);
    }

    /// Takes away what is selected, or else what lies between the caret and this place.
    fn delete(&mut self, to: Option<usize>, window: &Window, cx: &mut Context<Self>) {
        let caret = self.caret();
        let range = if self.selected.is_empty() {
            let to = to.unwrap_or(caret);
            caret.min(to)..caret.max(to)
        } else {
            self.selected.clone()
        };
        if !range.is_empty() {
            self.replace(range, "", window, cx);
        }
    }

    fn copy(&self, cx: &mut App) -> bool {
        if !self.selected.is_empty() {
            cx.write_to_clipboard(ClipboardItem::new_string(self.text[self.selected.clone()].to_owned()));
        }
        !self.selected.is_empty()
    }

    fn enter(&mut self, writes_line: bool, window: &Window, cx: &mut Context<Self>) {
        if writes_line && self.lines > 1 {
            self.replace(self.selected.clone(), "\n", window, cx);
        } else {
            cx.emit(FieldEvent::Entered);
        }
    }

    pub(super) fn index_at(&self, at: Point<Pixels>) -> usize {
        let index = self.drawn.as_ref().map_or(0, |(layout, bounds)| {
            layout.index_at(at - bounds.origin, bounds.size.width)
        });
        self.text.floor_char_boundary(index)
    }

    fn press(&mut self, event: &MouseDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        self.focus.focus(window, cx);
        let at = self.index_at(event.position);
        let first = match event.click_count {
            0 | 1 => at..at,
            2 => {
                let drawn = self.drawn.as_ref();
                let letter =
                    drawn.map(|(layout, bounds)| layout.letter_at(event.position - bounds.origin, bounds.size.width));
                word_at(&self.text, self.text.floor_char_boundary(letter.unwrap_or(at)))
            }
            _ => self.line_at(at),
        };
        if event.modifiers.shift {
            self.go(at, true, window, cx);
            let fixed = if self.reversed {
                self.selected.end
            } else {
                self.selected.start
            };
            self.dragging = Some(fixed..fixed);
        } else {
            let caret = self.drawn.as_ref().filter(|_| first.is_empty());
            let caret = caret.map(|(layout, bounds)| layout.stop_at(event.position - bounds.origin, bounds.size.width));
            self.go(caret.unwrap_or(first.start), false, window, cx);
            self.go(caret.unwrap_or(first.end), true, window, cx);
            self.dragging = Some(first);
        }
    }

    fn drag(&mut self, event: &MouseMoveEvent, window: &Window, cx: &mut Context<Self>) {
        let Some(first) = self
            .dragging
            .clone()
            .filter(|_| event.pressed_button == Some(MouseButton::Left))
        else {
            self.dragging = None;
            return;
        };
        let at = self.index_at(event.position);
        if self.selected.is_empty() && first == (at..at) {
            return;
        }
        let (range, reversed) = (first.start.min(at)..first.end.max(at), at < first.start);
        if (&range, reversed) != (&self.selected, self.reversed) {
            self.go(if reversed { range.end } else { range.start }, false, window, cx);
            self.go(if reversed { range.start } else { range.end }, true, window, cx);
        }
    }

    fn units_of(&self, range: &Range<usize>) -> Range<usize> {
        let count = |index: usize| self.text[..index].encode_utf16().count();
        count(range.start)..count(range.end)
    }

    /// The system counts in another unit than the text, and it can name places that are gone.
    fn bytes_of(&self, range: &Range<usize>) -> Range<usize> {
        let find = |wanted: usize| {
            let mut count = 0;
            let found = self.text.char_indices().find(|(_, c)| {
                let here = count >= wanted;
                count += c.len_utf16();
                here
            });
            found.map_or(self.text.len(), |(at, _)| at)
        };
        let start = find(range.start);
        start..find(range.end).max(start)
    }

    /// Moves the text as little as needed so that the caret is in sight.
    fn keep_in_sight(&mut self, layout: &Layout, full: Pixels, sight: Bounds<Pixels>) {
        let size = sight.size;
        if self.follow {
            let caret = layout.caret(self.caret(), full);
            let (right, bottom) = (caret.x.min(full - CARET) + CARET, caret.y + layout.line_height);
            self.moved.x = self
                .moved
                .x
                .clamp((right - size.width).max(px(0.)), caret.x.min(full - CARET).max(px(0.)));
            self.moved.y = self.moved.y.clamp((bottom - size.height).max(px(0.)), caret.y);
            self.follow = false;
        }
        self.moved.x = self.moved.x.clamp(px(0.), (full - size.width).max(px(0.)));
        self.moved.y = self
            .moved
            .y
            .clamp(px(0.), (layout.size().height - size.height).max(px(0.)));
    }

    /// The text as it is drawn: the words of the person, or what stands in an empty field.
    fn lines_in(&self, wrap: Pixels, window: &Window, cx: &App) -> Rc<Layout> {
        let mut style = (self.style)(cx);
        let text = if self.text.is_empty() {
            style.ink = Theme::global(cx).colours.text_tertiary.into();
            &self.placeholder
        } else {
            &self.text
        };
        self.lay_cached(&self.cached_layout, text.clone(), style, wrap, window, cx)
    }

    /// The places of the text. An empty field has none but its start, whatever words stand in it.
    fn places(&self, drawn: &Rc<Layout>, window: &Window, cx: &App) -> Rc<Layout> {
        if self.text.is_empty() {
            self.lay_cached(
                &self.cached_empty,
                SharedString::default(),
                (self.style)(cx),
                px(0.),
                window,
                cx,
            )
        } else {
            drawn.clone()
        }
    }

    fn lay_cached(
        &self,
        slot: &RefCell<Option<(LayoutKey, Rc<Layout>)>>,
        text: SharedString,
        style: TextStyle,
        wrap: Pixels,
        window: &Window,
        cx: &App,
    ) -> Rc<Layout> {
        let key = LayoutKey {
            content: Rc::new(Content::from(text)),
            style,
            code_ink: Theme::global(cx).colours.accent_strong.into(),
            boxes: Vec::new(),
            unfinished: self.unfinished.clone(),
            wrap: (self.lines > 1).then_some(wrap - CARET),
            scale_factor_bits: window.scale_factor().to_bits(),
            rem_size: window.rem_size(),
        };
        if let Some((cached_key, cached)) = slot.borrow().as_ref()
            && *cached_key == key
        {
            return cached.clone();
        }
        let layout = Rc::new(Layout::new(
            &key.content,
            &key.style,
            &key.boxes,
            key.unfinished.clone(),
            key.wrap,
            window,
            cx,
        ));
        *slot.borrow_mut() = Some((key, layout.clone()));
        layout
    }
}

impl Focusable for TextField {
    fn focus_handle(&self, _: &App) -> FocusHandle {
        self.focus.clone()
    }
}

/// What the keyboard of the system and its input methods ask and say.
impl EntityInputHandler for TextField {
    fn text_for_range(
        &mut self,
        range: Range<usize>,
        found: &mut Option<Range<usize>>,
        _: &mut Window,
        _: &mut Context<Self>,
    ) -> Option<String> {
        let range = self.bytes_of(&range);
        *found = Some(self.units_of(&range));
        Some(self.text[range].to_owned())
    }

    fn selected_text_range(&mut self, _: bool, _: &mut Window, _: &mut Context<Self>) -> Option<UTF16Selection> {
        Some(UTF16Selection {
            range: self.units_of(&self.selected),
            reversed: self.reversed,
        })
    }

    fn set_selected_text_range(&mut self, range: Range<usize>, window: &mut Window, cx: &mut Context<Self>) {
        let range = self.bytes_of(&range);
        self.go(range.start, false, window, cx);
        self.go(range.end, true, window, cx);
    }

    fn text_length_utf16(&mut self, _: &mut Window, _: &mut Context<Self>) -> Option<usize> {
        Some(self.text.encode_utf16().count())
    }

    fn marked_text_range(&self, _: &mut Window, _: &mut Context<Self>) -> Option<Range<usize>> {
        self.unfinished.as_ref().map(|range| self.units_of(range))
    }

    fn unmark_text(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.unfinished = None;
        window.notify_text_input_changed(&self.focus);
        cx.notify();
    }

    fn replace_text_in_range(
        &mut self,
        range: Option<Range<usize>>,
        text: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let range = range.map(|range| self.bytes_of(&range)).or(self.unfinished.clone());
        self.replace(range.unwrap_or(self.selected.clone()), text, window, cx);
        self.unfinished = None;
    }

    fn replace_and_mark_text_in_range(
        &mut self,
        range: Option<Range<usize>>,
        text: &str,
        selected: Option<Range<usize>>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let range = range.map(|range| self.bytes_of(&range)).or(self.unfinished.clone());
        let range = range.unwrap_or(self.selected.clone());
        let start = range.start;
        self.replace(range, text, window, cx);
        // The field may have changed the text on its way in.
        let end = self.selected.end;
        self.unfinished = (end > start).then_some(start..end);
        if let Some(part) = selected {
            let first = self.units_of(&(start..start)).start;
            let part = self.bytes_of(&(first + part.start..first + part.end));
            (self.selected, self.reversed) = (part.start.min(end)..part.end.min(end), false);
        }
    }

    fn bounds_for_range(
        &mut self,
        range: Range<usize>,
        _: Bounds<Pixels>,
        _: &mut Window,
        _: &mut Context<Self>,
    ) -> Option<Bounds<Pixels>> {
        let range = self.bytes_of(&range);
        let (layout, bounds) = self.drawn.as_ref()?;
        let room = bounds.size.width;
        let band = layout.bands(&range, room).into_iter().next();
        let caret = || Bounds::new(layout.caret(range.start, room), size(CARET, layout.line_height));
        Some(band.unwrap_or_else(caret) + bounds.origin)
    }

    fn character_index_for_point(&mut self, at: Point<Pixels>, _: &mut Window, _: &mut Context<Self>) -> Option<usize> {
        let index = self.index_at(at);
        Some(self.units_of(&(index..index)).start)
    }
}

/// The text of a field with its caret.
struct FieldText(Entity<TextField>);

struct Prepared {
    layout: Rc<Layout>,
    /// The text with all that is out of sight.
    text: Bounds<Pixels>,
    bands: Vec<Bounds<Pixels>>,
    caret: Option<Bounds<Pixels>>,
}

#[derive(Clone, PartialEq)]
struct FieldMeasureKey {
    text: SharedString,
    placeholder: SharedString,
    style: TextStyle,
    code_ink: Hsla,
    unfinished: Option<Range<usize>>,
    lines: usize,
    scale_factor_bits: u32,
    rem_size: Pixels,
}

impl Element for FieldText {
    type RequestLayoutState = ();
    type PrepaintState = Prepared;

    fn id(&self) -> Option<ElementId> {
        None
    }

    fn source_location(&self) -> Option<&'static std::panic::Location<'static>> {
        None
    }

    fn request_layout(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        window: &mut Window,
        cx: &mut App,
    ) -> (LayoutId, ()) {
        let mut style = Style::default();
        style.size.width = relative(1.).into();
        let measure_key = {
            let field = self.0.read(cx);
            let mut text_style = (field.style)(cx);
            if field.text.is_empty() {
                text_style.ink = Theme::global(cx).colours.text_tertiary.into();
            }
            FieldMeasureKey {
                text: field.text.clone(),
                placeholder: field.placeholder.clone(),
                style: text_style,
                code_ink: Theme::global(cx).colours.accent_strong.into(),
                unfinished: field.unfinished.clone(),
                lines: field.lines,
                scale_factor_bits: window.scale_factor().to_bits(),
                rem_size: window.rem_size(),
            }
        };
        let field = self.0.clone();
        let id = window.request_keyed_measured_layout(style, measure_key, move |known, available, window, cx| {
            let width = known.width.or(match available.width {
                gpui_kit::AvailableSpace::Definite(width) => Some(width),
                _ => None,
            });
            let field = field.read(cx);
            let layout = field.lines_in(width.unwrap_or(px(0.)), window, cx);
            let rows = if width.is_some() {
                layout.rows.len().min(field.lines)
            } else {
                1
            };
            size(width.unwrap_or(px(0.)), layout.line_height * rows as f32)
        });
        (id, ())
    }

    fn prepaint(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        bounds: Bounds<Pixels>,
        (): &mut (),
        window: &mut Window,
        cx: &mut App,
    ) -> Prepared {
        let field = self.0.read(cx);
        let layout = field.lines_in(bounds.size.width, window, cx);
        let drawn = field.places(&layout, window, cx);
        let full = bounds.size.width.max(layout.width + CARET);
        self.0.update(cx, |field, _| {
            field.keep_in_sight(&layout, full, bounds);
            let text = Bounds::new(bounds.origin - field.moved, size(full, layout.size().height));
            field.drawn = Some((drawn, text));
            let on_text = |place: Bounds<Pixels>| place + text.origin;
            let empty = field.text.is_empty();
            let top = if empty {
                Point::default()
            } else {
                layout.caret(field.caret(), full)
            };
            let top = point(top.x.min(full - CARET), top.y);
            let shown = field.caret_shown && field.selected.is_empty() && field.focus.is_focused(window);
            Prepared {
                text,
                bands: if empty {
                    Vec::new()
                } else {
                    layout.bands(&field.selected, full).into_iter().map(on_text).collect()
                },
                caret: shown.then(|| on_text(Bounds::new(top, size(CARET, layout.line_height)))),
                layout,
            }
        })
    }

    fn paint(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        bounds: Bounds<Pixels>,
        (): &mut (),
        prepared: &mut Prepared,
        window: &mut Window,
        cx: &mut App,
    ) {
        let focus = self.0.read(cx).focus.clone();
        window.handle_input(&focus, ElementInputHandler::new(bounds, self.0.clone()), cx);
        let field = self.0.clone();
        window.on_mouse_event(move |event: &MouseMoveEvent, phase, window, cx| {
            if phase.capture() && field.read(cx).dragging.is_some() {
                field.update(cx, |field, cx| field.drag(event, window, cx));
            }
        });
        let colours = Theme::global(cx).colours;
        window.with_content_mask(Some(gpui_kit::ContentMask { bounds }), |window| {
            for band in &prepared.bands {
                window.paint_quad(fill(*band, colours.accent_glow));
            }
            prepared.layout.paint(prepared.text, window, cx);
            if let Some(caret) = prepared.caret {
                window.paint_quad(fill(caret, colours.accent));
            }
        });
    }
}

impl Render for TextField {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        self.watched.get_or_insert_with(|| {
            [
                cx.on_focus(&self.focus, window, |this, _, cx| this.wake(cx)),
                cx.on_blur(&self.focus, window, |this, _, cx| {
                    this.blinking = None;
                    cx.notify();
                }),
            ]
        });
        macro_rules! on {
            ($element:expr, $($action:ident => $f:expr),* $(,)?) => {{
                fn typed<F: Fn(&mut TextField, &mut Window, &mut Context<TextField>)>(f: F) -> F { f }
                $element$(.on_action({ let f = typed($f); cx.listener(move |this, _: &$action, window, cx| f(this, window, cx)) }))*
            }};
        }
        let field = div()
            .id("field")
            .key_context(CONTEXT)
            .track_focus(&self.focus)
            .role(if self.lines > 1 {
                Role::MultilineTextInput
            } else {
                Role::TextInput
            })
            .aria_label(self.label.clone())
            .aria_value(self.text.clone())
            .aria_placeholder(self.placeholder.clone())
            .cursor(CursorStyle::IBeam)
            .w_full()
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(|this, event, window, cx| this.press(event, window, cx)),
            )
            .on_scroll(cx.listener(|this, event: &gpui_kit::ScrollEvent, _, cx| {
                let before = this.moved;
                let Some((layout, text)) = this.drawn.clone().filter(|_| this.lines > 1) else {
                    return;
                };
                let most = (text.size.height - layout.line_height * this.lines as f32).max(px(0.));
                this.moved.y = (before.y - event.delta.pixel_delta(layout.line_height).y).clamp(px(0.), most);
                if this.moved != before {
                    cx.stop_propagation();
                    cx.notify();
                }
            }))
            .child(FieldText(cx.entity()));
        let field = on!(field,
            Backspace => |this, window, cx| this.delete(next_letter(&this.text, this.caret(), false), window, cx),
            Delete => |this, window, cx| this.delete(next_letter(&this.text, this.caret(), true), window, cx),
            DeleteWordBack => |this, window, cx| this.delete(next_word(&this.text, this.caret(), false), window, cx),
            DeleteWordOn => |this, window, cx| this.delete(next_word(&this.text, this.caret(), true), window, cx),
            Left => |this, window, cx| this.go_beside(true, false, window, cx),
            Right => |this, window, cx| this.go_beside(false, false, window, cx),
            Up => |this, window, cx| this.go_over(false, false, window, cx),
            Down => |this, window, cx| this.go_over(true, false, window, cx),
            WordLeft => |this, window, cx| this.go_word(true, false, window, cx),
            WordRight => |this, window, cx| this.go_word(false, false, window, cx),
            LineLeft => |this, window, cx| this.go_edge(true, false, window, cx),
            LineRight => |this, window, cx| this.go_edge(false, false, window, cx),
            Home => |this, window, cx| this.go_end(false, false, window, cx),
            End => |this, window, cx| this.go_end(true, false, window, cx),
            Start => |this, window, cx| this.go(0, false, window, cx),
            Finish => |this, window, cx| this.go(this.text.len(), false, window, cx),
            SelectLeft => |this, window, cx| this.go_beside(true, true, window, cx),
            SelectRight => |this, window, cx| this.go_beside(false, true, window, cx),
            SelectUp => |this, window, cx| this.go_over(false, true, window, cx),
            SelectDown => |this, window, cx| this.go_over(true, true, window, cx),
            SelectWordLeft => |this, window, cx| this.go_word(true, true, window, cx),
            SelectWordRight => |this, window, cx| this.go_word(false, true, window, cx),
            SelectLineLeft => |this, window, cx| this.go_edge(true, true, window, cx),
            SelectLineRight => |this, window, cx| this.go_edge(false, true, window, cx),
        );
        on!(field,
            SelectHome => |this, window, cx| this.go_end(false, true, window, cx),
            SelectEnd => |this, window, cx| this.go_end(true, true, window, cx),
            SelectStart => |this, window, cx| this.go(0, true, window, cx),
            SelectFinish => |this, window, cx| this.go(this.text.len(), true, window, cx),
            SelectAll => |this, window, cx| {
                this.go(0, false, window, cx);
                this.go(this.text.len(), true, window, cx);
            },
            Copy => |this, _, cx| _ = this.copy(cx),
            Cut => |this, window, cx| {
                if this.copy(cx) {
                    this.delete(None, window, cx);
                }
            },
            Paste => |this, window, cx| {
                if let Some(text) = cx.read_from_clipboard().and_then(|item| item.text()) {
                    this.replace(this.selected.clone(), &text, window, cx);
                    this.typing = false;
                }
            },
            Undo => |this, window, cx| this.take_back(window, cx),
            Redo => |this, window, cx| this.make_again(window, cx),
            Enter => |this, window, cx| this.enter(this.enter_writes_line, window, cx),
            NewLine => |this, window, cx| this.enter(true, window, cx),
            ShowCharacters => |_, window, _| window.show_character_palette(),
        )
    }
}
