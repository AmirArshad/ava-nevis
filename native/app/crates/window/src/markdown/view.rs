//! Draws Markdown. Each text in it is a part of one selection, over all of its blocks.
use std::{rc::Rc, time::Duration};

use gpui_kit::{
    AnyElement, App, AppContext as _, ClipboardItem, Context, Entity, EventEmitter, IntoElement, MouseButton, Pixels,
    Render, Role, SharedString, Task, Window, base::TestSupportExt as _, component::tooltip::Tooltip, div, prelude::*,
    px, relative,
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
    /// The code that was copied a moment ago, and the end of that moment.
    copied: Option<(usize, Task<()>)>,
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
        Self {
            kind,
            text,
            citations,
            document,
            selection: cx.new(|cx| TextSelection::new(parts, None, cx)),
            copied: None,
        }
    }

    /// Lets a selection that is dragged over the edge move the area around the text.
    pub fn inside(self, scroller: Scroller, cx: &mut Context<Self>) -> Self {
        self.selection
            .update(cx, |selection, _| selection.scroll_with(scroller));
        self
    }

    /// Shows another text, or more of an answer that is being written. The same one again changes nothing.
    pub fn set_text(&mut self, text: impl Into<SharedString>, citations: Vec<Citation>, cx: &mut Context<Self>) {
        let text = text.into();
        if text == self.text && citations == self.citations {
            return;
        }
        self.document = Rc::new(read(&text, &citations, self.kind));
        (self.text, self.citations, self.copied) = (text, citations, None);
        let parts = parts_of(&self.document);
        self.selection
            .update(cx, |selection, cx| selection.set_parts(parts, cx));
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
            Block::Table { rtl, rows } => self.table(*rtl, rows),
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
    fn table(&self, rtl: bool, rows: &[Vec<usize>]) -> AnyElement {
        let colours = self.theme.colours;
        let columns = rows.iter().map(Vec::len).max().unwrap_or(0);
        let length = |number: &usize| {
            self.document.texts.get(*number).map_or(0, |text| {
                // A source is as wide as its name and time, with the edges of its button.
                let sources = text
                    .citations
                    .iter()
                    .map(|citation| citation.short_title().chars().count() + 10);
                text.content.text.chars().count() + sources.sum::<usize>()
            })
        };
        let share = |column: usize| {
            let longest = rows.iter().filter_map(|row| row.get(column)).map(length).max();
            longest.unwrap_or(0).clamp(6, 48) as f32
        };
        let shares: Vec<f32> = (0..columns).map(share).collect();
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
        let painter = Painter {
            view: &cx.entity(),
            selection: &self.selection,
            document: &self.document,
            copied: self.copied.as_ref().map(|(number, _)| *number),
            room: if self.kind == Kind::Chat { &CHAT } else { &SUMMARY },
            theme: *Theme::global(cx),
            cx,
        };
        let text = painter.stack(&self.document.blocks, None, false);
        TextSelection::area(&self.selection, div().id("markdown").w_full(), cx).child(text)
    }
}
