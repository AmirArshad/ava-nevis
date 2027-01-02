//! Draws Markdown. Each text in it is a part of one selection, over all of its blocks.
use std::{rc::Rc, time::Duration};

use gpui_kit::{
    AnyElement, App, AppContext as _, ClipboardItem, Context, Entity, EventEmitter, IntoElement, ListAlignment,
    ListState, MouseButton, Pixels, Render, Role, SharedString, Task, Window, base::TestSupportExt as _,
    component::tooltip::Tooltip, div, list, prelude::*, px, relative,
};

use super::{
    Citation, Kind,
    read::{Block, Document, read},
};
use crate::{
    fonts::Face,
    text::{Content, Direction, Paragraph, Part, Scroller, TextSelection, TextStyle},
    theme::{RADIUS_SM, RADIUS_XS, TEXT_LG, TEXT_MD, TEXT_SM, TEXT_XS, Theme},
};

// Sizes of `11-chat.css` and `05-transcript.css` that the theme does not have.
const LINES: f32 = 1.62;
const HEADING: Pixels = px(14.5);
const CODE: Pixels = px(12.5);
const COPIED: Duration = Duration::from_millis(1600);
const STREAM_COALESCE: Duration = Duration::from_millis(120);

/// The room around the blocks of one kind of text. Between two blocks the larger one counts.
struct Room {
    heading: (Pixels, Pixels),
    heading_lines: f32,
    paragraph: Pixels,
    list: (Pixels, Pixels),
    item: Pixels,
    indent: Pixels,
    quote: Pixels,
    quote_line: Pixels,
    quote_inset: (Pixels, Pixels),
    rule: Pixels,
}

const CHAT: Room = Room {
    heading: (px(14.), px(6.)),
    heading_lines: 1.3,
    paragraph: px(10.),
    list: (px(6.), px(10.)),
    item: px(4.),
    indent: px(22.),
    quote: px(10.),
    quote_line: px(3.),
    quote_inset: (px(6.), px(12.)),
    rule: px(10.),
};
const SUMMARY: Room = Room {
    heading: (px(18.), px(5.)),
    heading_lines: 1.4,
    paragraph: px(12.6),
    list: (px(0.), px(14.)),
    item: px(3.),
    indent: px(18.),
    quote: px(12.),
    quote_line: px(2.),
    quote_inset: (px(4.), px(16.)),
    rule: px(22.4),
};
const TABLE: Pixels = px(10.);

#[derive(Clone, Debug)]
pub enum MarkdownEvent {
    /// The person pressed a source.
    Opened(Citation),
}

pub struct Markdown {
    kind: Kind,
    pub(super) text: SharedString,
    citations: Vec<Citation>,
    pub(super) document: Rc<Document>,
    pub selection: Entity<TextSelection>,
    list: Option<ListState>,
    /// The code that was copied a moment ago, and the end of that moment.
    copied: Option<(usize, Task<()>)>,
    /// Pending coalesced streaming update and its flush timer.
    pending: Option<(SharedString, Vec<Citation>)>,
    streaming: Option<Task<()>>,
}

impl EventEmitter<MarkdownEvent> for Markdown {}

fn parts_of(document: &Document) -> Vec<Part> {
    let part = |text: &super::read::Text| Part {
        text: text.content.text.clone(),
        gap: text.gap,
    };
    document.texts.iter().map(part).collect()
}

impl Markdown {
    pub fn new(text: impl Into<SharedString>, citations: Vec<Citation>, kind: Kind, cx: &mut Context<Self>) -> Self {
        let text = text.into();
        let document = Rc::new(read(&text, &citations, kind));
        let parts = parts_of(&document);
        let block_of = document.block_of.clone();
        let list = ListState::new(document.blocks.len(), ListAlignment::Top, px(300.));
        let scroller = Scroller::List(list.clone());
        let selection = cx.new(|cx| {
            let mut selection = TextSelection::new(parts, Some(scroller), cx);
            selection.set_part_items(Some(block_of));
            selection
        });
        Self {
            kind,
            text,
            citations,
            document,
            selection,
            list: Some(list),
            copied: None,
            pending: None,
            streaming: None,
        }
    }

    /// Lets a selection that is dragged over the edge move an outer scroll area around the text.
    /// Disables the inner virtualized list so the outer scroller owns height and scrolling.
    pub fn inside(mut self, scroller: Scroller, cx: &mut Context<Self>) -> Self {
        self.list = None;
        self.selection.update(cx, |selection, _| {
            selection.scroll_with(scroller);
            selection.set_part_items(None);
        });
        self
    }

    pub fn list(&self) -> Option<&ListState> {
        self.list.as_ref()
    }

    /// Shows another text immediately. The same one again changes nothing.
    pub fn set_text(&mut self, text: impl Into<SharedString>, citations: Vec<Citation>, cx: &mut Context<Self>) {
        let text = text.into();
        self.pending = None;
        self.streaming = None;
        if text == self.text && citations == self.citations {
            return;
        }
        let preserve = !self.text.is_empty() && text.starts_with(self.text.as_str());
        self.apply_text(text, citations, preserve, cx);
    }

    /// Coalesces rapid streaming chunks before re-parsing, preserving valid selections when appending.
    pub fn stream_text(&mut self, text: impl Into<SharedString>, citations: Vec<Citation>, cx: &mut Context<Self>) {
        let text = text.into();
        if let Some((pending_text, pending_citations)) = &self.pending {
            if *pending_text == text && *pending_citations == citations {
                return;
            }
        } else if text == self.text && citations == self.citations {
            return;
        }
        if self.text.is_empty() {
            self.apply_text(text, citations, false, cx);
            return;
        }
        self.pending = Some((text, citations));
        if self.streaming.is_none() {
            self.streaming = Some(cx.spawn(async move |this, cx| {
                cx.background_executor().timer(STREAM_COALESCE).await;
                this.update(cx, |this, cx| this.flush_stream(cx)).ok();
            }));
        }
    }

    /// Applies any pending coalesced streaming update immediately.
    pub fn flush_stream(&mut self, cx: &mut Context<Self>) {
        self.streaming = None;
        let Some((text, citations)) = self.pending.take() else {
            return;
        };
        if text == self.text && citations == self.citations {
            return;
        }
        let preserve = !self.text.is_empty() && text.starts_with(self.text.as_str());
        self.apply_text(text, citations, preserve, cx);
    }

    fn apply_text(
        &mut self,
        text: SharedString,
        citations: Vec<Citation>,
        preserve_selection: bool,
        cx: &mut Context<Self>,
    ) {
        let old_doc = std::mem::replace(&mut self.document, Rc::new(read(&text, &citations, self.kind)));
        (self.text, self.citations, self.copied) = (text, citations, None);
        if let Some(list) = &self.list {
            let old_blocks = old_doc.blocks.len();
            let new_blocks = self.document.blocks.len();
            if preserve_selection && old_blocks > 0 {
                let common = old_doc.common_prefix_blocks(&self.document);
                if common < old_blocks || common < new_blocks {
                    list.splice(common..old_blocks, new_blocks - common);
                }
            } else {
                list.reset(new_blocks);
            }
        }
        let parts = parts_of(&self.document);
        let items = self.list.is_some().then(|| self.document.block_of.clone());
        self.selection.update(cx, |selection, cx| {
            selection.set_part_items(items);
            selection.update_parts(parts, preserve_selection, cx);
        });
        cx.notify();
    }

    fn copy(&mut self, number: usize, code: &str, cx: &mut Context<Self>) {
        cx.write_to_clipboard(ClipboardItem::new_string(code.to_owned()));
        let ends = cx.spawn(async move |this, cx| {
            cx.background_executor().timer(COPIED).await;
            let end = |this: &mut Self, cx: &mut Context<Self>| {
                this.copied = None;
                cx.notify();
            };
            // The text is gone, and its button with it.
            this.update(cx, end).ok();
        });
        self.copied = Some((number, ends));
        cx.notify();
    }
}

/// What the drawing of all blocks needs.
struct Painter<'a> {
    view: &'a Entity<Markdown>,
    selection: &'a Entity<TextSelection>,
    document: &'a Document,
    copied: Option<usize>,
    room: &'static Room,
    theme: Theme,
    cx: &'a App,
}

impl Painter<'_> {
    fn style(&self, size: Pixels, lines: f32) -> TextStyle {
        TextStyle::new(Face::Interface, size, lines, self.cx)
    }

    fn paragraph(&self, number: usize, style: TextStyle) -> Paragraph {
        let Some(text) = self.document.texts.get(number) else {
            return Paragraph::new(Rc::default(), style);
        };
        let buttons = text.citations.iter().enumerate();
        let buttons = buttons
            .map(|(place, citation)| self.source(number, place, citation))
            .collect();
        Paragraph::new(text.content.clone(), style)
            .part(self.selection, number)
            .boxes(buttons)
    }

    /// The button of a source. It stands in a line of text, and a press on it selects nothing.
    fn source(&self, number: usize, place: usize, citation: &Citation) -> AnyElement {
        let colours = self.theme.colours;
        let (title, time, action) = (citation.short_title(), citation.time(), citation.action());
        let rtl = crate::text::starts_rtl(&title);
        let label = match &time {
            Some(_) => format!("{title} · "),
            None if citation.from_summary => format!("{title} · Summary"),
            None => title,
        };
        let content = |text: String| {
            let direction = if rtl { Direction::Rtl } else { Direction::Ltr };
            Rc::new(Content {
                direction,
                ..Content::from(text)
            })
        };
        let style = |face| TextStyle::new(face, TEXT_SM, 1.45, self.cx).ink(colours.accent_strong);
        let (view, citation) = (self.view.clone(), citation.clone());
        let lit = Theme::tint(colours.accent, 0.25);
        div()
            .id(SharedString::from(format!(
                "source-{}-{number}-{place}",
                citation.evidence_id
            )))
            .test_support()
            .role(Role::Button)
            .aria_label(action.clone())
            .tab_index(0)
            .occlude()
            .cursor_pointer()
            .flex()
            .when(rtl, |button| button.flex_row_reverse())
            .px_2()
            .py(px(1.))
            .rounded_full()
            .border_1()
            .border_color(self.theme.line(colours.accent, 0.34))
            .bg(colours.accent_soft)
            .hover(|button| button.bg(lit).border_color(colours.accent_line))
            .focus_visible(|button| button.bg(lit).border_color(colours.accent))
            .tooltip(move |window, cx| Tooltip::new(action.clone()).build(window, cx))
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .on_click(move |_, _, cx| view.update(cx, |_, cx| cx.emit(MarkdownEvent::Opened(citation.clone()))))
            .child(Paragraph::new(content(label), style(Face::Interface)).unbroken())
            .children(time.map(|time| Paragraph::new(content(time), style(Face::Reading)).unbroken()))
            .into_any_element()
    }

    /// The room above and below a block.
    fn room_of(&self, block: &Block) -> (Pixels, Pixels) {
        match block {
            Block::Paragraph(_) => (px(0.), self.room.paragraph),
            Block::Heading(_) => self.room.heading,
            Block::List { .. } => self.room.list,
            Block::Quote { .. } => (self.room.quote, self.room.quote),
            Block::Code { .. } | Block::Table { .. } => (TABLE, TABLE),
            Block::Rule => (self.room.rule, self.room.rule),
        }
    }

    fn stack(&self, blocks: &[Block], ink: Option<gpui_kit::Rgba>, in_item: bool) -> AnyElement {
        let mut above = None;
        let children = blocks.iter().map(|block| {
            let (top, bottom) = self.room_of(block);
            // The words of an item are no paragraph of their own, so a list in it follows closely.
            let close = in_item && matches!(block, Block::List { .. });
            let gap = above.map_or(px(0.), |above: Pixels| if close { top } else { above.max(top) });
            above = Some(bottom);
            div().w_full().pt(gap).child(self.block(block, ink)).into_any_element()
        });
        div()
            .w_full()
            .flex()
            .flex_col()
            .children(children.collect::<Vec<_>>())
            .into_any_element()
    }

    fn block(&self, block: &Block, ink: Option<gpui_kit::Rgba>) -> AnyElement {
        let colours = self.theme.colours;
        let text = self.style(TEXT_LG, LINES).ink(ink.unwrap_or(colours.text_primary));
        match block {
            Block::Paragraph(number) => self.paragraph(*number, text).into_any_element(),
            Block::Heading(number) => {
                let style = self.style(HEADING, self.room.heading_lines).strong();
                self.paragraph(*number, style).into_any_element()
            }
            Block::List { start, rtl, items } => {
                let items = items.iter().enumerate().map(|(place, blocks)| {
                    let marker = start.map_or("•".to_owned(), |start| format!("{}.", start as usize + place));
                    self.item(marker, *rtl, place > 0, blocks, text)
                });
                div().w_full().children(items.collect::<Vec<_>>()).into_any_element()
            }
            Block::Quote { rtl, blocks } => {
                let (line, ground) = if self.room.quote_line == CHAT.quote_line {
                    (colours.accent, Theme::tint(colours.accent, 0.06))
                } else {
                    (colours.accent_line, colours.accent_soft.into())
                };
                let (top, side) = self.room.quote_inset;
                // Side by side, because a line on one side of a box would bend around its corners.
                div()
                    .w_full()
                    .flex()
                    .when(*rtl, |quote| quote.flex_row_reverse())
                    .child(div().flex_none().w(self.room.quote_line).bg(line))
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .px(side)
                            .py(top)
                            .bg(ground)
                            .map(|inner| {
                                if *rtl {
                                    inner.rounded_l(RADIUS_XS)
                                } else {
                                    inner.rounded_r(RADIUS_XS)
                                }
                            })
                            .child(self.stack(blocks, Some(colours.text_secondary), false)),
                    )
                    .into_any_element()
            }
            Block::Code { text, raw } => self.code(*text, raw),
            Block::Table { rtl, rows, shares } => self.table(*rtl, rows, shares),
            Block::Rule => div().w_full().h(px(1.)).bg(colours.hairline).into_any_element(),
        }
    }

    fn item(&self, marker: String, rtl: bool, follows: bool, blocks: &[Block], text: TextStyle) -> AnyElement {
        let direction = if rtl { Direction::Rtl } else { Direction::Ltr };
        let marker = Content {
            direction,
            ..Content::from(marker)
        };
        let tertiary = self.theme.colours.text_tertiary;
        let style = if self.room.indent == SUMMARY.indent {
            text.ink(tertiary)
        } else {
            text
        };
        // The marker hangs in front of the text and ends at the same distance from it, however long the number is.
        let marker = div()
            .flex_none()
            .w(self.room.indent)
            .flex()
            .map(|place| {
                if rtl {
                    place.justify_start().pl(px(6.))
                } else {
                    place.justify_end().pr(px(6.))
                }
            })
            .child(Paragraph::new(Rc::new(marker), style).unbroken());
        div()
            .w_full()
            .flex()
            .when(rtl, |item| item.flex_row_reverse())
            .when(follows, |item| item.pt(self.room.item))
            .child(marker)
            .child(div().flex_1().min_w_0().child(self.stack(blocks, None, true)))
            .into_any_element()
    }

    fn code(&self, number: usize, raw: &SharedString) -> AnyElement {
        let colours = self.theme.colours;
        let style = TextStyle::new(Face::Reading, CODE, 1.5, self.cx);
        let (view, raw) = (self.view.clone(), raw.clone());
        let copied = self.copied == Some(number);
        let button = div()
            .id(("copy", number))
            .test_support()
            .role(Role::Button)
            .aria_label(if copied { "Copied" } else { "Copy snippet" })
            .tab_index(0)
            .cursor_pointer()
            .px_2()
            .py(px(2.))
            .rounded(RADIUS_XS)
            .border_1()
            .border_color(colours.hairline)
            .bg(colours.surface_3)
            .text_color(colours.text_secondary)
            .hover(|button| {
                button
                    .text_color(colours.text_primary)
                    .border_color(colours.accent_line)
            })
            .focus_visible(|button| button.border_color(colours.accent))
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .on_click(move |_, _, cx| view.update(cx, |view, cx| view.copy(number, &raw, cx)))
            .child(if copied { "Copied" } else { "Copy" });
        div()
            .w_full()
            .rounded(RADIUS_SM)
            .border_1()
            .border_color(colours.hairline)
            .bg(colours.surface_0)
            .overflow_hidden()
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .px(px(10.))
                    .py(px(5.))
                    .bg(colours.surface_2)
                    .border_b_1()
                    .border_color(colours.hairline_soft)
                    .text_size(TEXT_XS)
                    .text_color(colours.text_tertiary)
                    .child("Snippet")
                    .child(button),
            )
            .child(
                div()
                    .id(("code", number))
                    .w_full()
                    .overflow_x_scroll()
                    .px(px(14.))
                    .py(px(12.))
                    .child(
                        div()
                            .flex()
                            .child(div().flex_none().child(self.paragraph(number, style).unbroken())),
                    ),
            )
            .into_any_element()
    }

    /// Each column gets room after the longest text in it, and the same in every row.
    fn table(&self, rtl: bool, rows: &[Vec<usize>], shares: &[f32]) -> AnyElement {
        let colours = self.theme.colours;
        let rows = rows.iter().enumerate().map(|(row, cells)| {
            let cells = shares.iter().enumerate().map(|(column, share)| {
                let style = self.style(TEXT_MD, LINES);
                let style = if row == 0 { style.strong() } else { style };
                div()
                    .flex_grow(*share)
                    .flex_basis(relative(0.))
                    .min_w_0()
                    .overflow_hidden()
                    .px(px(10.))
                    .py(px(6.))
                    .border_color(colours.hairline)
                    .when(
                        column > 0,
                        |cell| if rtl { cell.border_r_1() } else { cell.border_l_1() },
                    )
                    .children(cells.get(column).map(|number| self.paragraph(*number, style)))
            });
            div()
                .w_full()
                .flex()
                .when(rtl, |row| row.flex_row_reverse())
                .border_color(colours.hairline)
                .map(|line| {
                    if row == 0 {
                        line.bg(colours.surface_2)
                    } else {
                        line.border_t_1()
                    }
                })
                .children(cells.collect::<Vec<_>>())
        });
        div()
            .w_full()
            .border_1()
            .border_color(colours.hairline)
            .children(rows.collect::<Vec<_>>())
            .into_any_element()
    }
}

impl Render for Markdown {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let room = if self.kind == Kind::Chat { &CHAT } else { &SUMMARY };
        let copied = self.copied.as_ref().map(|(number, _)| *number);
        if let Some(state) = &self.list {
            let (view, selection, document) = (cx.entity(), self.selection.clone(), self.document.clone());
            let theme = *Theme::global(cx);
            let draw = move |ix: usize, _: &mut Window, cx: &mut App| {
                let Some(block) = document.blocks.get(ix) else {
                    return div().into_any_element();
                };
                let painter = Painter {
                    view: &view,
                    selection: &selection,
                    document: &document,
                    copied,
                    room,
                    theme,
                    cx,
                };
                let gap = if ix == 0 {
                    px(0.)
                } else {
                    let (_, above) = painter.room_of(&document.blocks[ix - 1]);
                    let (top, _) = painter.room_of(block);
                    above.max(top)
                };
                div()
                    .w_full()
                    .pt(gap)
                    .child(painter.block(block, None))
                    .into_any_element()
            };
            return TextSelection::area(&self.selection, div().id("markdown").size_full(), cx)
                .child(list(state.clone(), draw).size_full());
        }
        let painter = Painter {
            view: &cx.entity(),
            selection: &self.selection,
            document: &self.document,
            copied,
            room,
            theme: *Theme::global(cx),
            cx,
        };
        let text = painter.stack(&self.document.blocks, None, false);
        TextSelection::area(&self.selection, div().id("markdown").w_full(), cx).child(text)
    }
}
