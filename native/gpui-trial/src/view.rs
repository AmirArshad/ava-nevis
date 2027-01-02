//! The Library screen. With the feature `kit` the search field, the text, the Markdown and the scroll bars are GPUI Kit's.
use std::{ops::Range, path::PathBuf, time::Duration};

use gpui::{
    AnyElement, Context, Div, Entity, FontWeight, HighlightStyle, ListAlignment, ListState, Render,
    ScrollStrategy, SharedString, Stateful, Subscription, Task, UniformListScrollHandle, Window,
    div, list, prelude::*, px, relative, svg, uniform_list,
};

use crate::{
    library::{self, Block, Recording, clock},
    player::Player,
    theme::Theme,
};

#[cfg(not(feature = "kit"))]
use crate::{
    input::TextInput,
    select::{self, Selectable, Selection},
};
#[cfg(feature = "kit")]
use gpui_component::{
    input::{Input, InputState},
    scroll::{Scrollbar, ScrollbarMode},
    text::TextViewState,
};

pub const MONO: &str = "Cascadia Mono";
pub const PERSIAN: &str = "Vazirmatn";

pub const SUMMARY: &str = "# What was decided\n\nThe plan for **January** is agreed. The order of the work stays as it was, and the first review is on Friday.\n\n## Next steps\n\n- **Speaker 1** sends the draft on Wednesday.\n- Speaker 2 asks the people who use the room what they need.\n- The forecast for the second quarter is ready before the next meeting.\n\n## خلاصه فارسی\n\nبرنامه **ژانویه** تأیید شد و جلسه بعدی روز جمعه ساعت ۱۰ برگزار می‌شود.\n\n## Open\n\nNobody knows yet who pays for the second room. <b>Not bold</b>, [not a link](https://example.com) and ![not a picture](https://example.com/x.png).";

#[derive(Clone, Copy, PartialEq)]
pub enum Tab {
    Transcript,
    Summary,
}

pub struct Library {
    pub recordings: Vec<Recording>,
    pub shown: Vec<usize>,
    pub open: Option<usize>,
    pub blocks: Vec<Block>,
    pub tab: Tab,
    pub rows: UniformListScrollHandle,
    pub page: ListState,
    pub player: Option<Player>,
    ffmpeg: PathBuf,
    loading: Option<Task<()>>,
    ticking: Option<Task<()>>,
    #[cfg(not(feature = "kit"))]
    pub search: Entity<TextInput>,
    #[cfg(not(feature = "kit"))]
    pub selection: Selection,
    #[cfg(feature = "kit")]
    pub search: Entity<InputState>,
    #[cfg(feature = "kit")]
    pub summary: Entity<TextViewState>,
    _watch: Subscription,
    #[cfg(target_os = "macos")]
    pub idle: crate::spare::Idle,
}

impl Library {
    pub fn new(
        recordings: Vec<Recording>,
        ffmpeg: PathBuf,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        #[cfg(not(feature = "kit"))]
        let search = {
            let _ = &window;
            cx.new(|cx| TextInput::new("Search recordings…", cx))
        };
        #[cfg(feature = "kit")]
        let search = cx.new(|cx| InputState::new(window, cx).placeholder("Search recordings…"));
        let _watch = cx.observe(&search, |this, _, cx| this.filter(cx));
        Self {
            shown: (0..recordings.len()).collect(),
            recordings,
            open: None,
            blocks: Vec::new(),
            tab: Tab::Transcript,
            rows: UniformListScrollHandle::new(),
            page: ListState::new(0, ListAlignment::Top, px(300.)),
            player: None,
            ffmpeg,
            loading: None,
            ticking: None,
            search,
            #[cfg(not(feature = "kit"))]
            selection: Selection::new(cx),
            #[cfg(feature = "kit")]
            summary: cx.new(|cx| TextViewState::markdown(SUMMARY, cx)),
            _watch,
            #[cfg(target_os = "macos")]
            idle: crate::spare::Idle::new(
                crate::number("TRIAL_GIVE_BACK").map(std::time::Duration::from_secs_f64),
            ),
        }
    }

    pub fn query(&self, cx: &gpui::App) -> SharedString {
        #[cfg(not(feature = "kit"))]
        return self.search.read(cx).content.clone();
        #[cfg(feature = "kit")]
        return self.search.read(cx).value();
    }

    fn filter(&mut self, cx: &mut Context<Self>) {
        let query = self.query(cx).trim().to_lowercase();
        let shown: Vec<usize> = (0..self.recordings.len())
            .filter(|&i| self.recordings[i].folded.contains(&query))
            .collect();
        if shown != self.shown {
            self.shown = shown;
            self.rows.scroll_to_item(0, ScrollStrategy::Top);
            cx.notify();
        }
    }

    pub fn open(&mut self, index: usize, cx: &mut Context<Self>) {
        let recording = &self.recordings[index];
        self.open = Some(index);
        self.player = Some(Player::new(self.ffmpeg.clone(), &recording.audio));
        let path = recording.transcript.clone();
        let read = cx.background_spawn(async move {
            std::fs::read_to_string(path)
                .map(|text| library::parse_transcript(&text))
                .unwrap_or_default()
        });
        self.loading = Some(cx.spawn(async move |this, cx| {
            let blocks = read.await;
            this.update(cx, |this, cx| this.set_blocks(blocks, Tab::Transcript, cx))
                .ok();
        }));
        cx.notify();
    }

    fn set_blocks(&mut self, blocks: Vec<Block>, tab: Tab, cx: &mut Context<Self>) {
        // A guess for what was not drawn yet, so that the scroll bar has about its right size at once.
        self.page = ListState::new(blocks.len(), ListAlignment::Top, px(300.))
            .with_uniform_item_height(px(85.));
        self.blocks = blocks;
        self.tab = tab;
        #[cfg(not(feature = "kit"))]
        self.selection.clear();
        cx.notify();
    }

    pub fn show(&mut self, tab: Tab, cx: &mut Context<Self>) {
        match tab {
            Tab::Transcript => {
                if let Some(index) = self.open {
                    self.open(index, cx);
                }
            }
            Tab::Summary => {
                #[cfg(not(feature = "kit"))]
                self.set_blocks(library::parse_summary(SUMMARY), tab, cx);
                #[cfg(feature = "kit")]
                self.set_blocks(Vec::new(), tab, cx);
            }
        }
    }

    fn toggle_play(&mut self, cx: &mut Context<Self>) {
        let Some(player) = self.player.as_mut() else {
            return;
        };
        if player.is_playing() {
            player.pause();
            self.ticking = None;
        } else if player.play().is_ok() {
            self.ticking = Some(cx.spawn(async move |this, cx| {
                loop {
                    cx.background_executor()
                        .timer(Duration::from_millis(250))
                        .await;
                    if this.update(cx, |_, cx| cx.notify()).is_err() {
                        break;
                    }
                }
            }));
        }
        cx.notify();
    }

    fn rail(&self, t: Theme) -> Div {
        let button = |name: &str, on: bool| {
            div()
                .size(px(36.))
                .rounded(px(8.))
                .flex()
                .items_center()
                .justify_center()
                .when(on, |d| d.bg(t.hover))
                .child(icon(name, 18., if on { t.text } else { t.text3 }))
        };
        div()
            .w(px(56.))
            .h_full()
            .flex()
            .flex_col()
            .items_center()
            .gap(px(4.))
            .pt(px(66.))
            .border_r_1()
            .border_color(t.hairline)
            .child(button("record", false))
            .child(button("library", true))
            .child(button("chat", false))
            .child(button("import", false))
    }

    fn row(&self, position: usize, t: Theme, cx: &mut Context<Self>) -> Stateful<Div> {
        let index = self.shown[position];
        let recording = &self.recordings[index];
        let selected = self.open == Some(index);
        let act = |name: &str| {
            div()
                .size(px(28.))
                .rounded(px(5.))
                .flex()
                .items_center()
                .justify_center()
                .child(icon(name, 14., t.text2))
        };
        div()
            .id(("row", index))
            .group("row")
            .relative()
            .w_full()
            .h(px(43.))
            .px(px(8.))
            .pb(px(1.))
            .child(
                div()
                    .size_full()
                    .relative()
                    .rounded(px(7.))
                    .flex()
                    .items_center()
                    .gap(px(10.))
                    .pl(px(32.))
                    .pr(px(10.))
                    .text_size(px(13.))
                    .when(selected, |d| d.bg(t.selected))
                    .when(!selected, |d| d.group_hover("row", |d| d.bg(t.hover)))
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .truncate()
                            .child(recording.title.clone()),
                    )
                    .child(
                        div()
                            .flex()
                            .flex_none()
                            .items_center()
                            .text_size(px(12.))
                            .text_color(t.text3)
                            .group_hover("row", |d| d.invisible())
                            .child(
                                div()
                                    .size(px(6.))
                                    .rounded_full()
                                    .mr(px(9.))
                                    .bg(t.tags[recording.tag]),
                            )
                            .child(recording.day.clone())
                            .child(div().mx(px(6.)).child("·"))
                            .child(recording.length.clone()),
                    )
                    .child(
                        div()
                            .absolute()
                            .right(px(4.))
                            .flex()
                            .invisible()
                            .group_hover("row", |d| d.visible())
                            .child(act("rename"))
                            .child(act("delete")),
                    )
                    .when(selected, |d| {
                        d.child(
                            div()
                                .absolute()
                                .left_0()
                                .top(px(12.))
                                .bottom(px(12.))
                                .w(px(2.))
                                .rounded(px(2.))
                                .bg(t.accent),
                        )
                    }),
            )
            .when(!selected, |d| {
                d.child(
                    div()
                        .absolute()
                        .bottom_0()
                        .left(px(40.))
                        .right(px(18.))
                        .h(px(1.))
                        .bg(t.row_line),
                )
            })
            .on_click(cx.listener(move |this, _, _, cx| this.open(index, cx)))
    }

    fn sidebar(&mut self, t: Theme, cx: &mut Context<Self>) -> Div {
        let rows = uniform_list(
            "rows",
            self.shown.len(),
            cx.processor(move |this, range: Range<usize>, _, cx| {
                range.map(|i| this.row(i, t, cx)).collect::<Vec<_>>()
            }),
        )
        .track_scroll(&self.rows)
        .size_full();
        #[cfg(not(feature = "kit"))]
        let (field, bar) = (self.search.clone().into_any_element(), {
            let handle = self.rows.0.borrow().base_handle.clone();
            let drag = handle.clone();
            crate::scrollbar(
                -handle.offset().y,
                handle.max_offset().y,
                handle.bounds(),
                t,
                move |to, _| drag.set_offset(gpui::point(px(0.), -to)),
            )
        });
        #[cfg(feature = "kit")]
        let (field, bar) = (
            Input::new(&self.search)
                .appearance(false)
                .text_size(px(13.))
                .aria_label("Search recordings")
                .into_any_element(),
            Scrollbar::vertical(&self.rows)
                .mode(ScrollbarMode::Always)
                .into_any_element(),
        );
        card(t)
            .w(px(340.))
            .flex_none()
            .child(
                div()
                    .h(px(44.))
                    .px(px(18.))
                    .flex()
                    .items_center()
                    .justify_between()
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_size(px(13.))
                    .child("Recordings")
                    .child(
                        div()
                            .font_weight(FontWeight::NORMAL)
                            .text_color(t.text3)
                            .text_size(px(12.))
                            .child(format!("{}", self.shown.len())),
                    ),
            )
            .child(
                div()
                    .mx(px(10.))
                    .mb(px(10.))
                    .h(px(32.))
                    .px(px(10.))
                    .gap(px(8.))
                    .flex()
                    .items_center()
                    .text_size(px(13.))
                    .bg(t.ground)
                    .border_1()
                    .border_color(t.hairline_strong)
                    .rounded(px(6.))
                    .child(icon("search", 14., t.text3))
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .h_full()
                            .flex()
                            .items_center()
                            .child(field),
                    ),
            )
            .child(
                div().flex_1().min_h_0().relative().child(rows).child(
                    div()
                        .absolute()
                        .top_0()
                        .bottom_0()
                        .right_0()
                        .w(px(10.))
                        .child(bar),
                ),
            )
    }

    fn player_bar(&self, t: Theme, cx: &mut Context<Self>) -> Div {
        let length = self.open.map_or(0., |i| self.recordings[i].seconds);
        let (at, playing) = self
            .player
            .as_ref()
            .map_or((0., false), |p| (p.position().min(length), p.is_playing()));
        let track = div()
            .id("track")
            .flex_1()
            .h(px(24.))
            .flex()
            .items_center()
            .relative()
            .child(
                div()
                    .w_full()
                    .h(px(4.))
                    .rounded_full()
                    .bg(t.selected)
                    .child(
                        div()
                            .h_full()
                            .rounded_full()
                            .bg(t.accent)
                            .w(relative((at / length.max(1.)) as f32)),
                    ),
            );
        div()
            .flex()
            .items_center()
            .gap(px(8.))
            .h(px(38.))
            .text_size(px(12.))
            .text_color(t.text3)
            .child(
                div()
                    .id("play")
                    .size(px(34.))
                    .rounded_full()
                    .bg(t.accent)
                    .flex()
                    .items_center()
                    .justify_center()
                    .cursor_pointer()
                    .child(icon(
                        if playing { "pause" } else { "play" },
                        14.,
                        if t.dark { t.ground } else { t.card },
                    ))
                    .on_click(cx.listener(|this, _, _, cx| this.toggle_play(cx))),
            )
            .child(div().w(px(56.)).text_center().child(clock(at)))
            .child(track)
            .child(div().w(px(56.)).text_center().child(clock(length)))
            .child(div().text_color(t.text2).child("1×"))
            .child(icon("volume", 14., t.text3))
            .child(div().w(px(70.)).h(px(3.)).rounded_full().bg(t.text3))
    }

    fn block(&mut self, index: usize, t: Theme, _: &mut Context<Self>) -> AnyElement {
        let block = &self.blocks[index];
        #[cfg(not(feature = "kit"))]
        let text = self.selection.text(
            index,
            block,
            HighlightStyle {
                font_weight: Some(FontWeight::SEMIBOLD),
                ..Default::default()
            },
            HighlightStyle {
                background_color: Some(t.selection.into()),
                ..Default::default()
            },
        );
        #[cfg(feature = "kit")]
        let text = {
            let _ = HighlightStyle::default();
            // Plain selectable text loses the place in lines at the right edge, rich text does not.
            // shortcut: the text goes in as Markdown without escapes, good enough for made-up words
            if block.rtl {
                gpui_base::text::TextView::markdown(("text", index), block.text.clone())
                    .selectable(true)
                    .markdown_raw_html(false)
                    .into_any_element()
            } else {
                gpui_base::SelectableText::new(("text", index), block.text.clone())
                    .document_order(index as u64)
                    .into_any_element()
            }
        };
        let size = if block.heading { 15. } else { 13. };
        let paragraph = div()
            .w_full()
            .text_size(px(size))
            .line_height(px(size * 1.65))
            .font_family(if block.rtl { PERSIAN } else { MONO })
            // TRIAL_LEFT: does the selection of Persian fail because of the direction or because of the right edge?
            .when(block.rtl && std::env::var_os("TRIAL_LEFT").is_none(), |d| {
                d.text_right()
            })
            .when(block.rtl, |d| d.text_size(px(size * 1.08)))
            .when(block.heading, |d| {
                d.font_weight(FontWeight::SEMIBOLD).pt(px(8.))
            })
            .when(block.bullet, |d| d.pl(px(18.)))
            .child(text);
        div()
            .w_full()
            .px(px(24.))
            .pb(px(if block.head.is_some() { 18. } else { 10. }))
            .children(block.head.as_ref().map(|head| {
                let color = t.speakers[head.tone];
                div()
                    .flex()
                    .items_center()
                    .gap(px(8.))
                    .mb(px(2.))
                    .text_size(px(12.))
                    .text_color(t.text3)
                    .child(div().font_family(MONO).child(head.time.clone()))
                    .child(div().size(px(6.)).rounded_full().bg(color))
                    .child(
                        div()
                            .text_color(color)
                            .text_size(px(12.5))
                            .child(head.speaker.clone()),
                    )
            }))
            .child(paragraph)
            .into_any_element()
    }

    fn page(&mut self, t: Theme, cx: &mut Context<Self>) -> Div {
        let Some(open) = self.open else {
            return card(t)
                .flex_1()
                .min_w_0()
                .items_center()
                .justify_center()
                .text_color(t.text3)
                .text_size(px(13.))
                .child("Open a recording to read it here.");
        };
        let tab = |name: &'static str, is: Tab, this: &Self| {
            let on = this.tab == is;
            div()
                .id(name)
                .h(px(32.))
                .flex()
                .items_center()
                .text_size(px(13.))
                .cursor_pointer()
                .border_b_2()
                .border_color(if on {
                    t.accent.into()
                } else {
                    gpui::transparent_black()
                })
                .text_color(if on { t.text } else { t.text3 })
                .when(on, |d| d.font_weight(FontWeight::SEMIBOLD))
                .child(name)
        };
        let blocks = list(
            self.page.clone(),
            cx.processor(move |this, index, _, cx| this.block(index, t, cx)),
        )
        .size_full();
        #[cfg(not(feature = "kit"))]
        let body = {
            let drag = self.page.clone();
            let bar = crate::scrollbar(
                -self.page.scroll_px_offset_for_scrollbar().y,
                self.page.max_offset_for_scrollbar().y,
                self.page.viewport_bounds(),
                t,
                move |to, _| {
                    drag.set_offset_from_scrollbar(gpui::point(px(0.), -to));
                },
            );
            let holder = select::handlers(
                div().id("text").size_full().cursor_text(),
                &self.selection,
                cx,
            )
            .child(blocks);
            div().size_full().relative().child(holder).child(
                div()
                    .absolute()
                    .top_0()
                    .bottom_0()
                    .right_0()
                    .w(px(10.))
                    .child(bar),
            )
        };
        #[cfg(feature = "kit")]
        let body = match self.tab {
            Tab::Transcript => div()
                .size_full()
                .relative()
                .child(blocks)
                .child(
                    div()
                        .absolute()
                        .top_0()
                        .bottom_0()
                        .right_0()
                        .w(px(10.))
                        .child(Scrollbar::vertical(&self.page).mode(ScrollbarMode::Always)),
                )
                .into_any_element(),
            Tab::Summary => div()
                .id("summary")
                .size_full()
                .px(px(24.))
                .overflow_y_scroll()
                .text_size(px(13.))
                .font_family(MONO)
                .child(
                    gpui_base::text::TextView::new(&self.summary)
                        .selectable(true)
                        .markdown_raw_html(false)
                        .link(|_, _| None),
                )
                .into_any_element(),
        };
        let recording = &self.recordings[open];
        card(t)
            .flex_1()
            .min_w_0()
            .child(
                div()
                    .px(px(24.))
                    .pt(px(18.))
                    .flex()
                    .flex_col()
                    .gap(px(8.))
                    .child(
                        div()
                            .font_family(MONO)
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_size(px(17.))
                            .truncate()
                            .child(recording.title.clone()),
                    )
                    .child(
                        div()
                            .text_size(px(12.5))
                            .text_color(t.text3)
                            .child(recording.when.clone()),
                    )
                    .child(self.player_bar(t, cx)),
            )
            .child(
                div()
                    .px(px(24.))
                    .mt(px(6.))
                    .flex()
                    .gap(px(20.))
                    .border_b_1()
                    .border_color(t.hairline)
                    .child(
                        tab("Transcript", Tab::Transcript, self)
                            .on_click(cx.listener(|this, _, _, cx| this.show(Tab::Transcript, cx))),
                    )
                    .child(
                        tab("Summary", Tab::Summary, self)
                            .on_click(cx.listener(|this, _, _, cx| this.show(Tab::Summary, cx))),
                    ),
            )
            .child(div().flex_1().min_h_0().pt(px(14.)).child(body))
    }
}

#[cfg(not(feature = "kit"))]
impl Selectable for Library {
    fn selection(&mut self) -> &mut Selection {
        &mut self.selection
    }
    fn list(&self) -> ListState {
        self.page.clone()
    }
    fn blocks(&self) -> &[Block] {
        &self.blocks
    }
    fn selected_text(&self) -> String {
        self.selection.copy(&self.blocks)
    }
}

fn card(t: Theme) -> Div {
    div()
        .h_full()
        .flex()
        .flex_col()
        .overflow_hidden()
        .bg(t.card)
        .border_1()
        .border_color(t.hairline)
        .rounded(px(8.))
}

fn icon(name: &str, size: f32, color: gpui::Rgba) -> gpui::Svg {
    svg()
        .path(format!("{name}.svg"))
        .size(px(size))
        .flex_none()
        .text_color(color)
}

impl Render for Library {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let t = *cx.global::<Theme>();
        div()
            .size_full()
            .flex()
            .bg(t.ground)
            .text_color(t.text)
            .font_family(".SystemUIFont")
            .child({
                #[cfg(target_os = "macos")]
                let idle = self.idle.clone();
                gpui::canvas(|_, _, _| (), move |_, _, _window, _cx| {
                    #[cfg(target_os = "macos")]
                    idle.drawn(_window, _cx);
                })
                .absolute()
            })
            .child(self.rail(t))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .flex()
                    .flex_col()
                    .child(
                        div()
                            .h(px(55.))
                            .px(px(24.))
                            .flex()
                            .flex_col()
                            .justify_center()
                            .border_b_1()
                            .border_color(t.hairline)
                            .child(
                                div()
                                    .text_size(px(13.))
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .child("AvaNevis"),
                            )
                            .child(
                                div()
                                    .text_size(px(11.5))
                                    .text_color(t.text3)
                                    .child("Audio Recorder & Transcriber"),
                            ),
                    )
                    .child(
                        div()
                            .flex_1()
                            .min_h_0()
                            .p(px(16.))
                            .flex()
                            .gap(px(12.))
                            .child(self.sidebar(t, cx))
                            .child(self.page(t, cx)),
                    ),
            )
    }
}
