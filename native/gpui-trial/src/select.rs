//! Our own selection of text over the paragraphs of a list that draws only what can be seen. The ends of the selection
//! are places in the text (paragraph, byte), so they stay when a paragraph leaves the page.
use std::{cell::RefCell, collections::HashMap, ops::Range, rc::Rc};

use gpui::{
    App, ClipboardItem, Context, FocusHandle, HighlightStyle, KeyBinding, ListState, MouseButton,
    Pixels, Point, StyledText, TextLayout, Window, actions, prelude::*, px,
};

use crate::library::Block;

actions!(selectable, [CopyText, SelectEverything]);

pub fn bind_keys(cx: &mut App) {
    cx.bind_keys([
        KeyBinding::new("cmd-c", CopyText, Some("Page")),
        KeyBinding::new("cmd-a", SelectEverything, Some("Page")),
    ]);
}

type Place = (usize, usize);

pub struct Selection {
    pub focus: FocusHandle,
    from: Place,
    to: Place,
    dragging: bool,
    layouts: Rc<RefCell<HashMap<usize, TextLayout>>>,
}

impl Selection {
    pub fn new(cx: &mut App) -> Self {
        Self {
            focus: cx.focus_handle(),
            from: (0, 0),
            to: (0, 0),
            dragging: false,
            layouts: Rc::default(),
        }
    }

    pub fn clear(&mut self) {
        (self.from, self.to, self.dragging) = ((0, 0), (0, 0), false);
        self.layouts.borrow_mut().clear();
    }

    fn ends(&self) -> (Place, Place) {
        (self.from.min(self.to), self.from.max(self.to))
    }

    fn part(&self, index: usize, text: &str) -> Option<Range<usize>> {
        let (from, to) = self.ends();
        if from == to || index < from.0 || index > to.0 {
            return None;
        }
        Some(
            if index == from.0 { from.1 } else { 0 }..if index == to.0 { to.1 } else { text.len() },
        )
    }

    /// The text of a paragraph with what is selected in it, and its layout kept for the mouse.
    pub fn text(
        &self,
        index: usize,
        block: &Block,
        bold: HighlightStyle,
        mark: HighlightStyle,
    ) -> StyledText {
        let strong = block.strong.iter().map(|range| (range.clone(), bold));
        let marked = self
            .part(index, &block.text)
            .filter(|range| !range.is_empty())
            .map(|range| (range, mark));
        let text = StyledText::new(block.text.clone())
            .with_highlights(gpui::combine_highlights(strong, marked));
        self.layouts
            .borrow_mut()
            .insert(index, text.layout().clone());
        text
    }

    fn place(&self, list: &ListState, at: Point<Pixels>) -> Option<Place> {
        let layouts = self.layouts.borrow();
        let mut best: Option<(Pixels, Place)> = None;
        for (&index, layout) in layouts.iter() {
            // A list also measures paragraphs that it does not draw, and those have no place yet.
            let Some(item) = list
                .bounds_for_item(index)
                .filter(|item| item.intersects(&list.viewport_bounds()))
            else {
                continue;
            };
            let distance = if at.y < item.top() {
                item.top() - at.y
            } else if at.y > item.bottom() {
                at.y - item.bottom()
            } else {
                px(0.)
            };
            if best.as_ref().is_none_or(|(other, _)| distance < *other) {
                let (Ok(byte) | Err(byte)) = layout.index_for_position(at);
                best = Some((distance, (index, byte.min(layout.len()))));
            }
        }
        best.map(|(_, place)| place)
    }

    pub fn copy(&self, blocks: &[Block]) -> String {
        let (from, to) = self.ends();
        let parts = (from.0..=to.0).filter_map(|i| {
            blocks
                .get(i)
                .and_then(|b| self.part(i, &b.text).map(|range| &b.text[range]))
        });
        parts.collect::<Vec<_>>().join("\n\n")
    }
}

/// What the view that holds a selection gives to this file.
pub trait Selectable: Sized + 'static {
    fn selection(&mut self) -> &mut Selection;
    fn list(&self) -> ListState;
    fn blocks(&self) -> &[Block];
    fn selected_text(&self) -> String;
}

pub fn handlers<V: Selectable, E: InteractiveElement>(
    element: E,
    selection: &Selection,
    cx: &mut Context<V>,
) -> E {
    element
        .key_context("Page")
        .track_focus(&selection.focus)
        .on_action(cx.listener(|view, _: &CopyText, _, cx| {
            let text = view.selected_text();
            if !text.is_empty() {
                cx.write_to_clipboard(ClipboardItem::new_string(text));
            }
        }))
        .on_action(cx.listener(|view, _: &SelectEverything, _, cx| {
            let last = view.blocks().last().map_or(0, |b| b.text.len());
            let count = view.blocks().len();
            let selection = view.selection();
            (selection.from, selection.to) = ((0, 0), (count.saturating_sub(1), last));
            cx.notify();
        }))
        .on_mouse_down(
            MouseButton::Left,
            cx.listener(
                |view, event: &gpui::MouseDownEvent, window: &mut Window, cx| {
                    let list = view.list();
                    let selection = view.selection();
                    window.focus(&selection.focus, cx);
                    if let Some(place) = selection.place(&list, event.position) {
                        if !event.modifiers.shift {
                            selection.from = place;
                        }
                        selection.to = place;
                        selection.dragging = true;
                        cx.notify();
                    }
                },
            ),
        )
        .on_mouse_move(cx.listener(|view, event: &gpui::MouseMoveEvent, _, cx| {
            let list = view.list();
            let selection = view.selection();
            if !selection.dragging || event.pressed_button != Some(MouseButton::Left) {
                return;
            }
            // shortcut: scrolls only while the mouse moves, a timer when this becomes more than a trial
            let view_bounds = list.viewport_bounds();
            if event.position.y > view_bounds.bottom() - px(20.) {
                list.scroll_by(px(30.));
            } else if event.position.y < view_bounds.top() + px(20.) {
                list.scroll_by(px(-30.));
            }
            if let Some(place) = selection.place(&list, event.position) {
                selection.to = place;
                cx.notify();
            }
        }))
        .on_mouse_up(
            MouseButton::Left,
            cx.listener(|view, _, _, _| view.selection().dragging = false),
        )
}
