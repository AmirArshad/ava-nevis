//! Clicks, drags and keys in texts in both directions, with the fonts and the text system that the person has.
use std::{cell::RefCell, rc::Rc, time::Duration};

use gpui_kit::{Entity, IntoElement as _, ParentElement as _, Pixels, Point, Styled as _, div, point, px};

use super::{Content, FieldEvent, SelectableText, TextField, TextStyle, layout::starts_rtl};
use crate::{
    fonts::{Face, MONO, PERSIAN, SYSTEM, styled},
    stage::{Stage, inside},
    theme::{SPACE_3, TEXT_LG, TEXT_MD},
};

const PERSIAN_TEXT: &str = "امروز دربارهٔ نسخهٔ جدید برنامه صحبت می‌کنیم و قرار است فهرست کارها را تا پنجشنبه آماده کنیم.";
const MIXED: &str = "قیمت AvaNevis نسخهٔ 0.6 برابر ۱۲۵ دلار است";
const ENGLISH: &str = "We talked about the plan for سلام دنیا today.";
const JAPANESE: &str = "本日の会議では新しい計画について話しました。";
const EMOJI: &str = "Done 👩‍👩‍👧 and 🇮🇷 fine";

fn reading(cx: &gpui_kit::App) -> TextStyle {
    TextStyle::new(Face::Reading, TEXT_MD, 1.6, cx)
}

fn texts(width: f32, texts: &[&str]) -> Stage<SelectableText> {
    let contents: Vec<Content> = texts.iter().map(|text| text.to_string().into()).collect();
    Stage::open(width, 400., |_, cx| {
        SelectableText::new(contents, reading, cx)
            .row(|_, paragraph, _, _| div().pb(SPACE_3).child(paragraph).into_any_element())
    })
}

impl Stage<SelectableText> {
    /// On the screen, the place in front of the letter that begins at this byte.
    fn at(&mut self, number: usize, index: usize) -> Point<Pixels> {
        self.read(|view, cx| view.selection.read(cx).point_of(number, index).expect("it is drawn"))
    }

    /// A point on the letter at this byte.
    fn on_letter(&mut self, number: usize, index: usize) -> Point<Pixels> {
        self.read(|view, cx| view.selection.read(cx).middle_of(number, index).expect("it is drawn"))
    }

    fn selected(&mut self) -> String {
        self.read(|view, cx| view.selection.read(cx).selected_text())
    }
}

#[test]
fn a_drag_selects_what_it_passes_in_both_directions() {
    let mut stage = texts(900., &[MIXED, ENGLISH]);
    let (from, to) = (stage.at(0, 0), stage.at(0, MIXED.find("نسخهٔ").unwrap()));
    assert!(from.x > to.x, "Persian starts at the right: {from:?} {to:?}");
    stage.hold(&[inside(from, -1.), inside(to, 1.)]);
    stage.let_go(inside(to, 1.));
    assert_eq!(stage.selected(), "قیمت AvaNevis ");
    stage.press("secondary-c");
    assert_eq!(stage.copied().as_deref(), Some("قیمت AvaNevis "));

    // From one paragraph into the next one.
    let (from, to) = (stage.at(0, MIXED.find("دلار").unwrap()), stage.at(1, 9));
    stage.hold(&[inside(from, -1.), inside(to, 1.)]);
    stage.let_go(inside(to, 1.));
    assert_eq!(stage.selected(), "دلار است\n\nWe talked");
    stage.picture("text-selected-over-paragraphs");
}

#[test]
fn clicks_select_a_word_and_a_paragraph_and_nothing() {
    let mut stage = texts(900., &[MIXED, ENGLISH, EMOJI]);
    for (number, text, word) in [
        (0, MIXED, "نسخهٔ"),
        (0, MIXED, "AvaNevis"),
        (0, MIXED, "0.6"),
        (1, ENGLISH, "دنیا"),
        (2, EMOJI, "👩‍👩‍👧"),
    ] {
        let at = stage.on_letter(number, text.find(word).unwrap());
        stage.click(at, 2, false);
        assert_eq!(stage.selected(), word);
    }
    let at = stage.on_letter(1, 3);
    stage.click(at, 3, false);
    assert_eq!(stage.selected(), ENGLISH);
    stage.click(at, 1, false);
    assert_eq!(stage.selected(), "");
    // Nothing is selected, so what was copied before stays.
    let before = stage.copied();
    stage.press("secondary-c");
    assert_eq!(stage.copied(), before);
}

#[test]
fn shift_and_an_arrow_select_the_way_they_point() {
    let mut stage = texts(900., &[MIXED, ENGLISH]);
    let at = stage.at(0, 0);
    stage.click(inside(at, -1.), 1, false);
    stage.press("shift-left shift-left shift-left shift-left");
    assert_eq!(stage.selected(), "قیمت");
    stage.press("shift-right");
    assert_eq!(stage.selected(), "قیم");
    stage.press("shift-down");
    let selected = stage.selected();
    assert!(selected.starts_with(MIXED) && selected.contains("\n\n"), "{selected}");
    stage.press("secondary-a");
    assert_eq!(stage.selected(), format!("{MIXED}\n\n{ENGLISH}"));

    let at = stage.at(1, 0);
    stage.click(inside(at, 1.), 1, false);
    stage.press("shift-right shift-right");
    assert_eq!(stage.selected(), "We");
    let at = stage.at(1, 9);
    stage.click(inside(at, 1.), 1, true);
    assert_eq!(stage.selected(), "We talked");
}

#[test]
fn a_long_persian_text_wraps_from_the_top_and_stands_at_the_right() {
    let mut stage = texts(300., &[PERSIAN_TEXT]);
    let words: Vec<usize> = PERSIAN_TEXT.match_indices(' ').map(|(at, _)| at + 1).collect();
    let (first, last) = (stage.at(0, 0), stage.at(0, *words.last().unwrap()));
    assert!(last.y > first.y, "the end of a text is not in its first line");
    let right = px(300.) - crate::theme::SPACE_4;
    assert!((right - first.x).abs() < px(1.));
    // Every line starts at the right, and the order of the words is the order of the lines.
    let mut before = first;
    for word in words {
        let at = stage.at(0, word);
        assert!(at.y > before.y || at.x < before.x, "{word}");
        if at.y > before.y {
            assert!((right - at.x).abs() < px(1.), "a line starts at the right: {at:?}");
        }
        before = at;
    }
}

#[test]
fn no_line_is_wider_than_its_room() {
    let mut stage = texts(300., &[""]);
    let text =
        format!("Look at some-long-file-name.txt and {MIXED} {JAPANESE} then averyveryverylongwordwithoutanyend");
    let code = text.find("some").unwrap()..text.find(" and").unwrap();
    let marked = Content {
        marks: vec![(
            code,
            super::Mark {
                code: true,
                ..Default::default()
            },
        )],
        ..Content::from(text.clone())
    };
    for room in 60..400 {
        let room = px(room as f32);
        let layout =
            stage.on(|window, cx| super::layout::Layout::new(&marked, &reading(cx), &[], None, Some(room), window, cx));
        // The system rounds the width of a stretch.
        assert!(layout.width <= room + px(1.), "{:?} in {room:?}", layout.width);
        let whole: usize = layout.rows.iter().map(|row| row.range.len()).sum();
        assert_eq!(whole, text.len(), "no letter is lost");
    }
}

#[test]
fn letters_of_every_script_have_their_place() {
    let mut stage = texts(900., &[JAPANESE, EMOJI, "لا و می‌خواهم", "", "1. الف (ب) ج"]);
    for (number, text) in [(0, JAPANESE), (1, EMOJI), (2, "لا و می‌خواهم"), (4, "1. الف (ب) ج")] {
        let start = stage.at(number, 0);
        let way = if starts_rtl(text) { -1. } else { 1. };
        stage.click(inside(start, way), 1, false);
        let selection = stage.read(|view, _| view.selection.clone());
        for (at, _) in text.char_indices() {
            stage.read(|_, cx| selection.read(cx).point_of(number, at).expect("a place"));
        }
        // All letters are reached by the keys, and one that is made of several signs is passed at once.
        let letters = unicode_segmentation::UnicodeSegmentation::graphemes(text, true).count();
        let forward = if starts_rtl(text) { "shift-left" } else { "shift-right" };
        let mut steps = 0;
        while steps < letters * 2 && stage.read(|_, cx| selection.read(cx).end() != (number, text.len())) {
            stage.press(forward);
            steps += 1;
        }
        let end = stage.read(|_, cx| selection.read(cx).end());
        assert!(
            steps <= letters,
            "{text}: {steps} steps for {letters} letters, to {end:?} of {}",
            text.len()
        );
    }
    stage.picture("text-scripts");
}

fn transcript(count: usize) -> Vec<Content> {
    (0..count)
        .map(|number| match number % 3 {
            0 => format!("{number} {PERSIAN_TEXT}").into(),
            1 => format!("{number} {ENGLISH}").into(),
            _ => format!("{number} {JAPANESE}").into(),
        })
        .collect()
}

#[test]
fn a_long_transcript_draws_only_what_is_in_sight_and_is_copied_whole() {
    let drawn = Rc::new(RefCell::new(0));
    let count = drawn.clone();
    let mut stage = Stage::open(600., 400., |_, cx| {
        SelectableText::new(transcript(2500), reading, cx)
            .scrolling(cx)
            .row(move |_, paragraph, _, _| {
                *count.borrow_mut() += 1;
                div().pb(SPACE_3).child(paragraph).into_any_element()
            })
    });
    *drawn.borrow_mut() = 0;
    stage.draw();
    let here = *drawn.borrow();
    assert!((1..80).contains(&here), "{here} paragraphs were drawn");
    stage.picture("text-transcript");

    let at = stage.at(1, 0);
    stage.click(inside(at, 1.), 1, false);
    stage.press("secondary-a secondary-c");
    let all: Vec<String> = transcript(2500)
        .iter()
        .map(|content| content.text.to_string())
        .collect();
    assert_eq!(stage.copied(), Some(all.join("\n\n")));

    // What is selected stays when its start has left the page.
    stage.click(inside(at, 1.), 1, false);
    stage.act(|view, _, cx| {
        view.list().unwrap().scroll_by(px(4000.));
        cx.notify();
    });
    stage.draw();
    stage.click(point(px(300.), px(200.)), 1, true);
    let number = stage.read(|view, cx| view.selection.read(cx).end().0);
    assert!(number > 20, "{number}");
    let selected = stage.selected();
    assert!(selected.starts_with("1 We"), "{selected}");
    assert_eq!(selected.matches("\n\n").count(), number - 1);
}

#[test]
fn a_drag_over_the_edge_scrolls_and_stops() {
    let mut stage = Stage::open(600., 300., |_, cx| {
        SelectableText::new(transcript(300), reading, cx).scrolling(cx)
    });
    let at = stage.at(1, 0);
    stage.hold(&[inside(at, 1.), point(px(100.), px(340.))]);
    for _ in 0..60 {
        stage.cx.advance_clock(Duration::from_millis(33));
        stage.cx.run_until_parked();
        stage.draw();
    }
    let far = stage.read(|view, cx| view.selection.read(cx).end().0);
    assert!(far > 10, "{far}");
    stage.let_go(point(px(100.), px(340.)));
    for _ in 0..10 {
        stage.cx.advance_clock(Duration::from_millis(33));
        stage.cx.run_until_parked();
        stage.draw();
    }
    assert_eq!(stage.read(|view, cx| view.selection.read(cx).end().0), far);
}

#[test]
fn another_text_takes_the_selection_over() {
    struct Two([Entity<SelectableText>; 2]);
    impl gpui_kit::Render for Two {
        fn render(&mut self, _: &mut gpui_kit::Window, _: &mut gpui_kit::Context<Self>) -> impl gpui_kit::IntoElement {
            div().children(self.0.clone())
        }
    }
    let mut stage = Stage::open(600., 300., |_, cx| {
        Two([MIXED, ENGLISH]
            .map(|text| gpui_kit::AppContext::new(cx, |cx| SelectableText::new(vec![text.into()], reading, cx))))
    });
    let both = stage.read(|view, _| view.0.clone());
    for (this, other) in [(0, 1), (1, 0)] {
        let at = stage.read(|_, cx| both[this].read(cx).selection.read(cx).point_of(0, 0).unwrap());
        stage.click(inside(at, if this == 0 { -1. } else { 1. }), 2, false);
        let texts = [this, other].map(|at| stage.read(|_, cx| both[at].read(cx).selection.read(cx).selected_text()));
        assert!(!texts[0].is_empty() && texts[1].is_empty(), "{texts:?}");
    }
}

#[test]
fn each_script_is_set_in_its_font() {
    let mut stage = texts(900., &[MIXED]);
    let fonts = |stage: &mut Stage<SelectableText>, text: &str, face: Face| {
        let content = Content::from(text.to_owned());
        stage.on(|window, cx| {
            let style = TextStyle::new(face, px(10.), 1.6, cx);
            let layout = super::layout::Layout::new(&content, &style, &[], None, None, window, cx);
            layout.fonts(cx)
        })
    };
    let found = fonts(&mut stage, "Plan سلام ok", Face::Reading);
    assert_eq!(
        found,
        [(MONO, px(10.)), (PERSIAN, px(10.87)), (MONO, px(10.))],
        "Persian in a left-to-right line"
    );
    assert_eq!(fonts(&mut stage, "سلام Plan", Face::Reading), [(PERSIAN, px(10.87))]);
    assert_eq!(
        fonts(&mut stage, "Plan سلام", Face::Interface),
        [(SYSTEM, px(10.)), (PERSIAN, px(10.))]
    );
}

#[test]
fn both_weights_of_both_fonts_are_there() {
    let mut stage = texts(300., &[""]);
    let ids: std::collections::HashSet<_> = stage.on(|_, cx| {
        let text = cx.text_system();
        [
            (SYSTEM, false),
            (MONO, false),
            (MONO, true),
            (PERSIAN, false),
            (PERSIAN, true),
        ]
        .map(|(family, strong)| text.resolve_font(&styled(family, strong, false)))
        .into()
    });
    assert_eq!(ids.len(), 5, "one that is missing is replaced by another");
}

fn field(lines: usize, text: &str) -> Stage<TextField> {
    let text = text.to_owned();
    let mut stage = Stage::open(360., 200., |window, cx| {
        let style = |cx: &gpui_kit::App| TextStyle::new(Face::Reading, TEXT_LG, 1.5, cx);
        let mut field = TextField::new("Title", style, cx).placeholder("Name").lines(lines);
        field.set_text(text, cx);
        gpui_kit::Focusable::focus_handle(&field, cx).focus(window, cx);
        field
    });
    stage.draw();
    stage
}

impl Stage<TextField> {
    fn state(&mut self) -> (String, std::ops::Range<usize>) {
        self.read(|field, _| (field.text().to_string(), field.selected.clone()))
    }

    /// Where the caret stands in the text, also when a part of it is out of sight.
    fn caret_in_text(&mut self) -> Pixels {
        self.draw();
        self.read(|field, _| field.drawn.as_ref().unwrap().0.caret(field.caret(), px(0.)).x)
    }

    /// Where the caret is drawn.
    fn caret(&mut self) -> Point<Pixels> {
        self.draw();
        self.read(|field, _| {
            let (layout, bounds) = field.drawn.as_ref().expect("it is drawn");
            bounds.origin + layout.caret(field.caret(), bounds.size.width)
        })
    }
}

#[test]
fn the_arrows_of_a_field_move_the_caret_the_way_they_point() {
    for text in ["سلام دنیا", MIXED, ENGLISH, "abc", "12 سلام 34", JAPANESE, EMOJI] {
        let letters = unicode_segmentation::UnicodeSegmentation::graphemes(text, true).count();
        for (key, other, way) in [("left", "right", -1.), ("right", "left", 1.)] {
            let mut stage = field(1, text);
            for _ in 0..letters {
                stage.press(other);
            }
            let (mut before, mut steps) = (stage.caret_in_text(), 0);
            loop {
                stage.press(key);
                let now = stage.caret_in_text();
                if now == before {
                    break;
                }
                assert!(
                    (now - before) * way > px(0.),
                    "{text}: {key} went from {before:?} to {now:?}"
                );
                (before, steps) = (now, steps + 1);
            }
            assert!(steps + 1 >= letters, "{text}: {steps} steps for {letters} letters");
        }
    }
}

#[test]
fn persian_stands_at_the_right_of_a_field_with_one_line_or_many() {
    for lines in [1, 5] {
        let mut stage = field(lines, "");
        assert!(stage.caret().x < px(30.));
        stage.write("سلام");
        assert_eq!(stage.state(), ("سلام".to_owned(), 8..8));
        let at = stage.caret();
        assert!(at.x > px(280.) && at.x < px(330.), "{at:?}");
        stage.press("home");
        assert!(stage.caret().x > at.x, "a Persian line begins at the right");
        stage.picture(&format!("field-persian-{lines}"));
    }
    let mut stage = field(5, &format!("{PERSIAN_TEXT}\nPlan for today\n{MIXED}"));
    stage.picture("field-many-lines");
    let end = stage.caret();
    stage.press("up");
    let up = stage.caret();
    assert!(up.y < end.y && (up.x - end.x).abs() < px(12.), "{up:?} {end:?}");
}

#[test]
fn a_field_writes_takes_back_and_copies() {
    let mut stage = field(1, "");
    stage.write("one two");
    stage.press("backspace");
    assert_eq!(stage.state().0, "one tw");
    stage.press("secondary-z");
    assert_eq!(stage.state().0, "one two");
    stage.press("secondary-z");
    assert_eq!(stage.state().0, "one ");
    stage.press("secondary-shift-z secondary-a secondary-x");
    assert_eq!(
        (stage.state().0.as_str(), stage.copied().as_deref()),
        ("", Some("one two"))
    );
    stage.press("secondary-v secondary-v");
    assert_eq!(stage.state(), ("one twoone two".to_owned(), 14..14));
    // One line stays one line.
    stage
        .cx
        .update(|cx| cx.write_to_clipboard(gpui_kit::ClipboardItem::new_string("a\r\nb\nc".into())));
    stage.press("secondary-a secondary-v");
    assert_eq!(stage.state().0, "a b c");
}

/// The words in an empty field are no text: nothing can be reached or marked in them.
#[test]
fn the_words_in_an_empty_field_are_no_places() {
    for lines in [1, 3] {
        for clicks in [1, 2, 3] {
            let mut stage = field(lines, "");
            let start = stage.caret();
            stage.click(inside(start, 30.), clicks, false);
            assert_eq!(stage.state(), (String::new(), 0..0), "{clicks} clicks");
            stage.press("right shift-right end");
            assert_eq!(stage.state().1, 0..0);
            stage.hold(&[inside(start, 1.), inside(start, 40.)]);
            stage.let_go(inside(start, 40.));
            stage.write("é");
            assert_eq!(stage.state(), ("é".to_owned(), 2..2));
        }
    }
}

/// A click can come before the new text is drawn.
#[test]
fn a_shorter_text_does_not_break_a_click_on_the_old_one() {
    let mut stage = field(1, ENGLISH);
    stage.press("home");
    let start = stage.caret();
    let view = stage.view.clone();
    stage.on(|window, cx| {
        view.update(cx, |field, cx| {
            field.set_text("é", cx);
            let to = field.index_at(inside(start, 1000.));
            assert_eq!(to, 2);
            field.put_caret(1, false, window, cx);
            assert_eq!(field.selected, 0..0);
        });
    });
}

#[test]
fn enter_says_so_and_writes_a_line_only_where_there_are_many() {
    for (lines, after) in [(1, "ab"), (3, "ab\n")] {
        let mut stage = field(lines, "ab");
        let events = Rc::new(RefCell::new(Vec::new()));
        let (seen, view) = (events.clone(), stage.view.clone());
        let listening = stage
            .cx
            .update(|cx| cx.subscribe(&view, move |_, event: &FieldEvent, _| seen.borrow_mut().push(*event)));
        stage.press("enter");
        assert_eq!(events.borrow_mut().drain(..).collect::<Vec<_>>(), [FieldEvent::Entered]);
        stage.press("shift-enter");
        assert_eq!(stage.state().0, after);
        drop(listening);
    }
}

#[test]
fn a_field_is_marked_with_the_mouse_and_moves_sideways() {
    let mut stage = field(1, ENGLISH);
    let end = stage.caret();
    assert!(end.x < px(350.), "the caret of a long text is in sight: {end:?}");
    stage.press("home");
    let start = stage.caret();
    stage.click(inside(start, 30.), 2, false);
    assert_eq!(stage.state().1, 3..9);
    stage.click(inside(start, 30.), 3, false);
    assert_eq!(stage.state().1, 0..ENGLISH.len());
    stage.press("home");
    stage.hold(&[inside(start, 1.), inside(start, 40.)]);
    stage.let_go(inside(start, 40.));
    let (_, range) = stage.state();
    assert!(range.start == 0 && (3..8).contains(&range.end), "{range:?}");
    stage.picture("field-one-line-selected");
}

#[test]
fn an_input_method_shows_its_letters_and_ends_them() {
    let mut stage = field(1, "x😀");
    let view = stage.view.clone();
    let compose =
        |stage: &mut Stage<TextField>,
         act: &dyn Fn(&mut TextField, &mut gpui_kit::Window, &mut gpui_kit::Context<TextField>)| {
            let view = view.clone();
            stage.on(|window, cx| view.update(cx, |field, cx| act(field, window, cx)));
            stage.draw();
        };
    use gpui_kit::EntityInputHandler as _;
    compose(&mut stage, &|field, window, cx| {
        field.replace_and_mark_text_in_range(None, "に", Some(1..1), window, cx)
    });
    compose(&mut stage, &|field, window, cx| {
        field.replace_and_mark_text_in_range(None, "にほん", Some(3..3), window, cx);
        // The system counts a letter like this one twice.
        assert_eq!(field.marked_text_range(window, cx), Some(3..6));
        assert!(field.bounds_for_range(3..6, Default::default(), window, cx).is_some());
    });
    stage.picture("field-input-method");
    compose(&mut stage, &|field, window, cx| {
        field.replace_text_in_range(None, "日本", window, cx);
        assert_eq!(field.marked_text_range(window, cx), None);
        // A place that is not there.
        assert_eq!(field.text_for_range(90..99, &mut None, window, cx).as_deref(), Some(""));
    });
    assert_eq!(stage.state(), ("x😀日本".to_owned(), 11..11));
    stage.press("secondary-z");
    assert_eq!(stage.state().0, "x😀", "what was tried is one change");
}

#[test]
fn nothing_is_drawn_when_nothing_changes() {
    struct Watched(Entity<TextField>, Rc<RefCell<u32>>);
    impl gpui_kit::Render for Watched {
        fn render(&mut self, _: &mut gpui_kit::Window, _: &mut gpui_kit::Context<Self>) -> impl gpui_kit::IntoElement {
            *self.1.borrow_mut() += 1;
            div().child(self.0.clone())
        }
    }
    let frames = Rc::new(RefCell::new(0));
    let count = frames.clone();
    let mut stage = Stage::open(360., 200., |window, cx| {
        let style = |cx: &gpui_kit::App| TextStyle::new(Face::Reading, TEXT_LG, 1.5, cx);
        let field = gpui_kit::AppContext::new(cx, |cx| TextField::new("Title", style, cx));
        gpui_kit::Focusable::focus_handle(&field, cx).focus(window, cx);
        Watched(field, count)
    });
    stage.write("a");
    for _ in 0..30 {
        stage.cx.advance_clock(Duration::from_millis(500));
        stage.cx.run_until_parked();
    }
    let blinked = *frames.borrow();
    assert!(blinked > 15, "the caret blinks at first: {blinked}");
    for _ in 0..30 {
        stage.cx.advance_clock(Duration::from_millis(500));
        stage.cx.run_until_parked();
    }
    assert_eq!(*frames.borrow(), blinked, "the caret has to come to rest");
    assert!(
        stage.read(|view, cx| view.0.read(cx).caret_shown),
        "and it rests in sight"
    );
}

#[test]
fn texts_and_fields_are_let_go() {
    let mut stage = texts(400., &[MIXED]);
    let before = stage.cx.update(|cx| cx.leak_detector_snapshot());
    for _ in 0..3 {
        let window = stage
            .cx
            .open_window(gpui_kit::size(px(300.), px(200.)), |window, cx| {
                gpui_kit::AppContext::new(cx, |cx| {
                    let field = TextField::new("Title", reading, cx).lines(3);
                    gpui_kit::Focusable::focus_handle(&field, cx).focus(window, cx);
                    field
                })
            })
            .unwrap();
        stage.cx.run_until_parked();
        stage
            .cx
            .update_window(window.into(), |_, window, cx| {
                gpui_kit::test::TestWindowExt::input(window, "سلام", cx);
                window.remove_window();
            })
            .unwrap();
        stage.cx.run_until_parked();
        let text = stage.cx.update(|cx| {
            gpui_kit::AppContext::new(cx, |cx| SelectableText::new(transcript(9), reading, cx).scrolling(cx))
        });
        stage.cx.update(|_| drop(text));
    }
    stage.cx.run_until_parked();
    // Only what a window does makes this app let go of things.
    stage.draw();
    stage.cx.update(|cx| cx.assert_no_new_leaks(&before));
}

#[test]
fn paragraph_and_field_reuse_cached_layout_and_invalidate_on_change() {
    use super::layout::{layout_build_count, reset_layout_build_count};

    let mut stage = texts(300., &[PERSIAN_TEXT]);
    // Unchanged redraw reuses cached Rc<Layout> with 0 Layout::new calls.
    reset_layout_build_count();
    stage.draw();
    assert_eq!(layout_build_count(), 0, "unchanged paragraph redraw should hit cache");

    // Changing content builds Layout::new once (shared between request_layout and prepaint), not twice.
    reset_layout_build_count();
    stage.act(|view, _, cx| view.set_contents(vec![ENGLISH.into()], cx));
    stage.draw();
    assert_eq!(
        layout_build_count(),
        1,
        "changed paragraph should build Layout once per frame, not twice"
    );
    reset_layout_build_count();
    stage.draw();
    assert_eq!(layout_build_count(), 0);

    // Changing theme invalidates cache (ink / code_ink changed).
    let was_light = stage.read(|_, cx| crate::theme::Theme::global(cx).look.light);
    reset_layout_build_count();
    stage.on(|_, cx| {
        crate::theme::Theme::show(
            crate::theme::Look {
                light: !was_light,
                more_contrast: false,
            },
            cx,
        )
    });
    stage.act(|_, _, cx| cx.notify());
    stage.draw();
    assert_eq!(
        layout_build_count(),
        1,
        "theme change should invalidate paragraph cache"
    );

    // Multiline TextField: caret blinks must not rebuild Layout.
    let mut field_stage = field(3, PERSIAN_TEXT);
    reset_layout_build_count();
    for _ in 0..4 {
        field_stage.cx.advance_clock(Duration::from_millis(500));
        field_stage.cx.run_until_parked();
        field_stage.draw();
    }
    assert_eq!(layout_build_count(), 0, "caret blink must not rebuild field layout");

    // Editing text rebuilds Layout once, then subsequent redraws hit cache.
    reset_layout_build_count();
    field_stage.write("!");
    field_stage.draw();
    assert_eq!(layout_build_count(), 1, "typing should build field layout once");
    reset_layout_build_count();
    field_stage.draw();
    assert_eq!(layout_build_count(), 0);
}

#[test]
fn edge_drag_stops_notifying_at_bounds_and_resumes_when_dragged_back() {
    // 1. Short non-scrollable list: dragging past the bottom stops the timer and stops redrawing.
    let mut short = Stage::open(600., 300., |_, cx| {
        SelectableText::new(transcript(2), reading, cx).scrolling(cx)
    });
    let at = short.at(0, 0);
    short.hold(&[inside(at, -1.), point(px(100.), px(360.))]);
    for _ in 0..5 {
        short.cx.advance_clock(Duration::from_millis(33));
        short.cx.run_until_parked();
        short.draw();
    }
    assert!(
        !short.read(|view, cx| view.selection.read(cx).is_scrolling()),
        "short list must stop edge-scroll timer once clamped"
    );
    short.let_go(point(px(100.), px(360.)));

    // 2. Scrollable list: stops at bottom, then resumes when dragged past the top, then stops at top.
    let mut tall = Stage::open(600., 240., |_, cx| {
        SelectableText::new(transcript(30), reading, cx).scrolling(cx)
    });
    let at = tall.at(0, 0);
    tall.hold(&[inside(at, -1.), point(px(100.), px(340.))]);
    for _ in 0..80 {
        tall.cx.advance_clock(Duration::from_millis(33));
        tall.cx.run_until_parked();
        tall.draw();
    }
    let at_bottom = tall.read(|view, cx| {
        (
            view.selection.read(cx).is_scrolling(),
            view.list().unwrap().logical_scroll_top().item_ix,
        )
    });
    assert!(!at_bottom.0, "scrollable list must stop timer at bottom bound");
    assert!(at_bottom.1 > 0, "should have scrolled down before clamping");

    // Drag back past the top edge: scrolling resumes and moves back up, then stops at top.
    tall.on(|window, cx| {
        use gpui_kit::test::TestEventExt as _;
        window.pointer_move(point(px(100.), px(-40.)), Some(gpui_kit::MouseButton::Left), cx);
    });
    for _ in 0..80 {
        tall.cx.advance_clock(Duration::from_millis(33));
        tall.cx.run_until_parked();
        tall.draw();
    }
    let at_top = tall.read(|view, cx| {
        (
            view.selection.read(cx).is_scrolling(),
            view.list().unwrap().logical_scroll_top(),
        )
    });
    assert!(!at_top.0, "scrollable list must stop timer at top bound");
    assert_eq!(at_top.1.item_ix, 0, "dragging above top must resume scrolling to top");
    tall.let_go(point(px(100.), px(-40.)));
}

#[test]
fn multi_part_selection_clears_when_intermediate_or_start_part_grows() {
    let mut stage = texts(600., &["hello", "abc", "world"]);
    let from = stage.at(0, 2);
    let to = stage.at(2, 3);
    stage.hold(&[inside(from, 1.), inside(to, 1.)]);
    stage.let_go(inside(to, 1.));
    assert_eq!(stage.selected(), "llo\n\nabc\n\nwor");

    // End part growing past `to.1` preserves the exact selection.
    stage.act(|view, _, cx| {
        let parts = ["hello", "abc", "world!"]
            .into_iter()
            .map(|text| super::Part {
                text: text.into(),
                gap: "\n\n",
            })
            .collect();
        view.selection.update(cx, |sel, cx| sel.update_parts(parts, true, cx));
    });
    assert_eq!(stage.selected(), "llo\n\nabc\n\nwor");

    // Intermediate part growing from "abc" to "abcd" must clear selection instead of copying "d".
    stage.act(|view, _, cx| {
        let parts = ["hello", "abcd", "world!"]
            .into_iter()
            .map(|text| super::Part {
                text: text.into(),
                gap: "\n\n",
            })
            .collect();
        view.selection.update(cx, |sel, cx| sel.update_parts(parts, true, cx));
    });
    assert_eq!(stage.selected(), "");

    // Re-select across parts and verify start part growing at its tail also clears selection.
    stage.act(|view, _, cx| view.set_contents(vec!["hello".into(), "abc".into(), "world".into()], cx));
    stage.draw();
    let from = stage.at(0, 2);
    let to = stage.at(2, 3);
    stage.hold(&[inside(from, 1.), inside(to, 1.)]);
    stage.let_go(inside(to, 1.));
    assert_eq!(stage.selected(), "llo\n\nabc\n\nwor");
    stage.act(|view, _, cx| {
        let parts = ["hello!", "abc", "world"]
            .into_iter()
            .map(|text| super::Part {
                text: text.into(),
                gap: "\n\n",
            })
            .collect();
        view.selection.update(cx, |sel, cx| sel.update_parts(parts, true, cx));
    });
    assert_eq!(stage.selected(), "");
}

#[test]
fn area_edge_drag_unlatches_when_scroll_offset_changes() {
    use gpui_kit::{AppContext as _, InteractiveElement as _, ScrollHandle, StatefulInteractiveElement as _};

    struct AreaHost {
        handle: ScrollHandle,
        text: Entity<SelectableText>,
    }
    impl gpui_kit::Render for AreaHost {
        fn render(&mut self, _: &mut gpui_kit::Window, _: &mut gpui_kit::Context<Self>) -> impl gpui_kit::IntoElement {
            div()
                .id("area-scroll")
                .size_full()
                .overflow_y_scroll()
                .track_scroll(&self.handle)
                .child(self.text.clone())
        }
    }

    let mut stage = Stage::open(600., 220., |_, cx| {
        let handle = ScrollHandle::new();
        let text = cx.new(|cx| {
            let view = SelectableText::new(transcript(25), reading, cx);
            view.selection
                .update(cx, |sel, _| sel.scroll_with(super::Scroller::Area(handle.clone())));
            view
        });
        AreaHost { handle, text }
    });

    let at = stage.read(|host, cx| host.text.read(cx).selection.read(cx).point_of(0, 0).unwrap());
    stage.hold(&[inside(at, -1.), point(px(100.), px(280.))]);
    for _ in 0..80 {
        stage.cx.advance_clock(Duration::from_millis(33));
        stage.cx.run_until_parked();
        stage.draw();
    }
    let (scrolling_at_bottom, bottom_offset) = stage.read(|host, cx| {
        (
            host.text.read(cx).selection.read(cx).is_scrolling(),
            host.handle.offset().y,
        )
    });
    assert!(!scrolling_at_bottom, "area drag must clamp at bottom bound");
    assert!(bottom_offset < px(0.), "should have scrolled down: {bottom_offset:?}");

    // Simulate wheel scroll up while pointer remains outside the bottom edge.
    stage.act(|host, _, cx| {
        host.handle.set_offset(point(px(0.), bottom_offset + px(120.)));
        cx.notify();
    });
    stage.draw();
    // Moving the pointer slightly outside the bottom edge must unlatch and resume scrolling.
    stage.on(|window, cx| {
        use gpui_kit::test::TestEventExt as _;
        window.pointer_move(point(px(100.), px(285.)), Some(gpui_kit::MouseButton::Left), cx);
    });
    assert!(
        stage.read(|host, cx| host.text.read(cx).selection.read(cx).is_scrolling()),
        "area drag must unlatch after scroll offset changes"
    );
    stage.let_go(point(px(100.), px(285.)));
}
