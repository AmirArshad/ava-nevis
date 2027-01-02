//! The cases of `tests/js/chat-markdown-renderer-fixture.js` and `markdown-render-helpers.test.js`, and real presses.
use std::{cell::RefCell, rc::Rc, time::Duration};

use gpui_kit::{
    Entity, Pixels, Point, px,
    test::{TestQueryExt as _, TestWindowExt as _},
};

use super::{
    Citation, Kind, Markdown, MarkdownEvent,
    read::{Block, Document, read},
    words::{isolate_quotes, without_tags},
};
use crate::{
    stage::Stage,
    text::{BOX, Direction, ISOLATE, ISOLATE_END},
};

fn citation(id: &str, recording: &str, title: &str, start: Option<f64>) -> Citation {
    Citation {
        evidence_id: id.to_owned().into(),
        recording_id: recording.to_owned().into(),
        title: title.to_owned().into(),
        start,
        from_summary: start.is_none(),
    }
}

fn planning() -> Vec<Citation> {
    vec![citation("E1", "recording-1", "Q4 Planning", Some(862.))]
}

/// The blocks in short, with the side on which each begins.
fn shape(document: &Document) -> String {
    fn side(rtl: bool) -> &'static str {
        if rtl { "right" } else { "left" }
    }
    fn blocks(document: &Document, list: &[Block]) -> String {
        let all = list.iter().map(|block| match block {
            Block::Paragraph(number) => text(document, "p", *number),
            Block::Heading(number) => text(document, "h", *number),
            Block::List { start, rtl, items } => {
                let items: Vec<String> = items.iter().map(|item| blocks(document, item)).collect();
                format!(
                    "{}({} {})",
                    start.map_or("ul".into(), |at| format!("ol{at}")),
                    side(*rtl),
                    items.join(", ")
                )
            }
            Block::Quote { rtl, blocks: inner } => format!("quote({} {})", side(*rtl), blocks(document, inner)),
            Block::Code { text: number, .. } => text(document, "code", *number),
            Block::Table { rtl, rows, .. } => {
                let cells = rows.iter().flatten().map(|cell| text(document, "cell", *cell));
                format!("table({} {})", side(*rtl), cells.collect::<Vec<_>>().join(", "))
            }
            Block::Rule => "rule".into(),
        });
        all.collect::<Vec<_>>().join("; ")
    }
    fn text(document: &Document, name: &str, number: usize) -> String {
        let way = match document.texts[number].content.direction {
            Direction::Auto => "-",
            Direction::Ltr => "left",
            Direction::Rtl => "right",
        };
        format!("{name} {way}")
    }
    blocks(document, &document.blocks)
}

/// All words, with the name of each source where its button stands.
fn words(document: &Document) -> Vec<String> {
    let text = |text: &super::read::Text| {
        let mut names = text
            .citations
            .iter()
            .map(|citation| format!("<{}>", citation.evidence_id));
        let words = text.content.text.chars().map(|c| match c {
            BOX => names.next().expect("a source for each box"),
            ISOLATE | ISOLATE_END => String::new(),
            c => c.to_string(),
        });
        words.collect()
    };
    document.texts.iter().map(text).collect()
}

fn chat(text: &str) -> Vec<String> {
    words(&read(text, &planning(), Kind::Chat))
}

const HOSTILE: &str = r#"# Launch Decisions

| Topic | Owner |
| --- | --- |
| Beta | Alice [E1] |

> Quoted note `[E1]` inside code must stay plain [E99].

```js
const marker = "[E1]";
```

<script>window.__xss = 1;</script>
<img src=x onerror="window.__xss = 2">
<a href="javascript:window.__xss = 3">Evil Link</a>
<svg onload="window.__xss = 4"></svg>
<button class="chat-citation-pill" data-meeting-id="forged">Forged Pill</button>"#;

#[test]
fn only_a_source_of_the_app_becomes_a_button() {
    let document = read(HOSTILE, &planning(), Kind::Chat);
    assert_eq!(
        shape(&document),
        "h left; table(left cell left, cell left, cell left, cell left); quote(left p left); code left; p left"
    );
    let sources: Vec<_> = document.texts.iter().flat_map(|text| &text.citations).collect();
    assert_eq!(sources, [&planning()[0]]);
    let words = words(&document);
    assert_eq!(words[4], "Alice <E1>");
    assert_eq!(words[5], "Quoted note [E1] inside code must stay plain .");
    assert_eq!(words[6], "const marker = \"[E1]\";");
    // The tags are words like any other.
    assert!(words[7].starts_with("<script>window") && words[7].contains("data-meeting-id=\"forged\""));
}

#[test]
fn a_written_sign_does_not_take_the_button_of_a_source() {
    assert_eq!(
        chat("False claim &#xFFFC; Real claim [E1]"),
        ["False claim  Real claim <E1>"]
    );
}

/// A few short rows under a wide header would be drawn as a million cells.
#[test]
fn a_table_that_grows_when_it_is_drawn_stays_words() {
    let wide = |columns: usize, rows: usize| {
        let line = |cell: &str| format!("|{}\n", format!("{cell}|").repeat(columns));
        format!("{}{}{}", line("a"), line("-"), "|b\n".repeat(rows))
    };
    assert!(shape(&read(&wide(10, 20), &[], Kind::Chat)).starts_with("table("));
    for hostile in [
        wide(1000, 1000),
        format!("> {}", wide(1000, 1000).replace('\n', "\n> ")),
    ] {
        let document = read(&hostile, &[], Kind::Chat);
        assert_eq!(document.texts.len(), 1);
        assert!(document.texts[0].content.text.contains("|b"), "no word is lost");
    }
}

#[test]
fn an_attack_leaves_nothing_but_words() {
    for (attack, left) in [
        (
            "<script>window.__xss = 1</script>x",
            "<script>window.__xss = 1</script>x",
        ),
        (
            "<img src=x onerror=\"window.__xss = 1\">",
            "<img src=x onerror=\"window.__xss = 1\">",
        ),
        ("![a](https://evil.example/p.png)", "a"),
        ("![](https://evil.example/p.png)", ""),
        ("[x](javascript:window.__xss=1)", "x"),
        ("[x](https://evil.example)", "x"),
        ("<https://evil.example>", "https://evil.example"),
        ("https://evil.example", "https://evil.example"),
        ("[E1](https://evil.example)", "E1"),
        (
            "[x][y]\n\n[y]: https://evil.example",
            "[x][y]|[y]: https://evil.example",
        ),
        (
            "<p style=\"background:url(https://evil.example)\" onclick=x id=meeting-title class=y>t</p>",
            "t",
        ),
        (
            "<iframe srcdoc=\"<script>parent.__xss = 1</script>\"></iframe>",
            "<iframe srcdoc=\"<script>parent.__xss = 1</script>\"></iframe>",
        ),
        ("```\n</code><img src=x>\n```", "</code><img src=x>"),
        (
            "&lt;img src=x onerror=window.__xss=1&gt;",
            "<img src=x onerror=window.__xss=1>",
        ),
        ("| a |\n|--|\n| <b onmouseover=\"window.__xss = 1\">z</b> |", "a|z"),
        // Our own sign for a button, without one.
        ("a\u{fffc}b", "ab"),
        ("a&#xFFFC;b&#65532;", "ab"),
        ("![a&#xFFFC;b](p.png)", "ab"),
    ] {
        for kind in [Kind::Chat, Kind::Summary] {
            let document = read(attack, &planning(), kind);
            assert_eq!(words(&document).join("|"), left, "{attack}");
            assert!(document.texts.iter().all(|text| text.citations.is_empty()), "{attack}");
        }
    }
}

#[test]
fn what_looks_like_a_tag_stays_and_what_shapes_a_text_goes() {
    for (text, left) in [
        ("- [x] Done\n- [ ] Open", "☑ Done|☐ Open"),
        ("- [x] Done\n\n- [ ] Open", "☑ Done|☐ Open"),
        (
            "Use vector<int> and List<String> here.",
            "Use vector<int> and List<String> here.",
        ),
        ("H<sub>2</sub>O\n\none<br>two", "H2O|one\ntwo"),
        (
            "<config>\n<name>x</name>\n</config>",
            "<config>\n<name>x</name>\n</config>",
        ),
        ("| a |\n|--|\n| x<br>y |", "a|x\ny"),
        ("1 < 2 and some_file_name", "1 < 2 and some_file_name"),
        ("one\ntwo", "one\ntwo"),
        ("one  \ntwo", "one\ntwo"),
    ] {
        assert_eq!(chat(text).join("|"), left);
    }
    let summary = read("one\ntwo  \nthree [E1]", &planning(), Kind::Summary);
    assert_eq!(
        words(&summary),
        ["one two\nthree [E1]"],
        "a summary flows, and has no sources"
    );
    assert_eq!(without_tags("<div>a</div><p>b</p>", true), "a\nb\n");
    assert_eq!(without_tags("<b", true), "<b");
}

#[test]
fn the_same_source_is_not_drawn_twice_in_a_row() {
    let song = |id: &str, start| citation(id, "m1", "Song Demo", start);
    let citations = [
        song("E1", Some(11.1)),
        song("E2", Some(11.8)),
        song("E3", Some(45.)),
        citation("E4", "m2", "Design Review", None),
    ];
    let words = |text: &str| words(&read(text, &citations, Kind::Chat));
    assert_eq!(
        words("Verse one [E1][E1] [E2] moves to verse two [E3]. Again [E1]. Summary says [E4] [E4]."),
        ["Verse one <E1> moves to verse two <E3>. Again <E1>. Summary says <E4>."]
    );
    assert_eq!(
        words("[E1] **[E1]** [E3]`[E3]`[E3]\n[E3]\n\n[E3]"),
        ["<E1> <E3>[E3]<E3>\n<E3>", "<E3>"]
    );
}

#[test]
fn a_source_has_a_short_name_and_its_time() {
    let label = |title: &str, start| {
        let citation = citation("E1", "m", title, start);
        (citation.short_title(), citation.time(), citation.action())
    };
    let some = |text: &str| Some(text.to_owned());
    assert_eq!(
        label("Q4 Planning", Some(862.9)),
        ("Q4 Planning".into(), some("14:22"), "Open Q4 Planning at 14:22".into())
    );
    assert_eq!(
        label("", Some(3665.)),
        ("Recording".into(), some("1:01:05"), "Open recording at 1:01:05".into())
    );
    assert_eq!(label("Q4", None).2, "Open Q4 summary");
    assert_eq!(label("Q4", Some(f64::NAN)).1, None);
    let long = "A Very Long Recording Title That Exceeds Thirty Four Characters";
    assert_eq!(label(long, None).0, "A Very Long Recording Title That…");
}

const PERSIAN: &str = "## تصمیم‌ها

بودجه ۲۵ درصد بیشتر شد [E1].

1. نخستین کار
2. Second task in English.

> یک نقل قول

| موضوع | مسئول |
| --- | --- |
| `some_file_name` | سارا |

```js
const some_file_name = 1;
```

An English paragraph with some_file_name.";

const QUOTES: &str = "مارکو گفت \"The price is fixed.\" (قیمت ثابت است.) [E1]

“Il prezzo è fisso!” (قیمت ثابت است) را مارکو گفت [E1]

- «Fixed.» را گفت [E1]";

const SPEAKERS: &str = "## Modena یا میلان برای ویترین‌ها

- Speaker 3 پیشنهاد کرد که می‌توان صرفه‌جویی کرد [E1].
- Speaker 2 گفت: \"Io preferisco il fornitore di Milano, perché consegna in tre settimane.\" (من میلان را ترجیح می‌دهم.)
- Speaker 1: بله

Speaker 1 تصمیم گرفت با میلان بماند
Speaker 3 قول داد تماس بگیرد

1. نخست
2. Second task in English, with many more letters.

علی said that the price stays the same.

Marco said \"قیمت ثابت است\" yesterday.";

#[test]
fn each_block_begins_on_the_side_of_most_of_its_letters() {
    for (text, expected) in [
        (
            PERSIAN,
            "h right; p right; ol1(right p right, p left); quote(right p right); \
             table(right cell right, cell right, cell right, cell right); code left; p left",
        ),
        (QUOTES, "p right; p right; ul(right p right)"),
        (
            "Marco said “قیمت ثابت است.” (The price is fixed.) and left [E1]\n\n“قیمت ثابت است.” is what Marco said [E1]",
            "p left; p left",
        ),
        (
            SPEAKERS,
            "h right; ul(right p right, p right, p right); p right; ol1(right p right, p left); p left; p left",
        ),
        ("۱۲", "p -"),
        (
            "- a\n  - ب پ ت\n  - ج چ ح",
            "ul(right p left; ul(right p right, p right))",
        ),
    ] {
        for kind in [Kind::Chat, Kind::Summary] {
            assert_eq!(shape(&read(text, &planning(), kind)), expected);
        }
    }
}

#[test]
fn a_quote_and_its_translation_keep_their_own_order() {
    let quotes = |text: &str| {
        let marked = isolate_quotes(text);
        let parts = marked
            .split(ISOLATE)
            .skip(1)
            .map(|part| part.split(ISOLATE_END).next().unwrap_or("").to_owned());
        assert_eq!(marked.replace([ISOLATE, ISOLATE_END], ""), text);
        parts.collect::<Vec<_>>().join("|")
    };
    for (text, expected) in [
        ("a \"b c\" (d) e", "b c|d"),
        ("“a” „b“ „c” «d» 「e」 『f』", "a|b|c|d|e|f"),
        ("”sv” »da« »fi»", "sv|da|fi"),
        ("‘it’s fine’ (ok)", "it’s fine|ok"),
        // Measures, years, apostrophes and what never closes.
        ("a 5\" and 6\" pipe", ""),
        ("the ‘90s and ‘80s’ style", ""),
        ("don’t ‘ x’ “a\nb” \"\" “", ""),
        ("”a ”b", ""),
    ] {
        assert_eq!(quotes(text), expected, "{text}");
    }
}

#[test]
fn a_text_made_to_hang_or_overflow_is_read_in_time() {
    let started = std::time::Instant::now();
    for text in [
        ">".repeat(50_000),
        "- ".repeat(20_000) + "a",
        "1. ".repeat(20_000) + "a",
        "*a ".repeat(4_000) + &"b* ".repeat(4_000),
        "*a **b ".repeat(600) + "c",
        "[".repeat(50_000),
        "![".repeat(20_000),
        "[a](".repeat(4_000),
        "<b".repeat(60_000),
        "“a ".repeat(50_000),
        "`".repeat(9_999) + "a",
        "|a".repeat(9_000) + "\n" + &"|-".repeat(9_000) + "\n|b",
        ("|a".repeat(40) + "\n") + &"|-".repeat(40) + "\n" + &("|b".repeat(40) + "\n").repeat(90),
        ("|a".repeat(90) + "\n") + &"|-".repeat(90) + "\n" + &("|b".repeat(90) + "\n").repeat(900),
        "a\n".repeat(90_000),
        "a\n".repeat(3_900),
        "- a\n".repeat(3_900),
        "سلام [E1] ".repeat(9_000),
    ] {
        let document = read(&text, &planning(), Kind::Chat);
        assert!(
            !document.texts.is_empty() || !document.blocks.is_empty(),
            "{}",
            &text[..8]
        );
        println!("{:?} {:?}", text.chars().take(8).collect::<String>(), started.elapsed());
    }
    assert!(started.elapsed() < Duration::from_secs(10), "{:?}", started.elapsed());
}

fn open(text: &str, kind: Kind, width: f32, height: f32) -> Stage<Markdown> {
    let text = text.to_owned();
    Stage::open(width, height, |_, cx| Markdown::new(text, planning(), kind, cx))
}

impl Stage<Markdown> {
    fn selection(&mut self) -> Entity<crate::text::TextSelection> {
        self.read(|view, _| view.selection.clone())
    }

    fn at(&mut self, number: usize, index: usize) -> Point<Pixels> {
        let selection = self.selection();
        self.read(|_, cx| selection.read(cx).middle_of(number, index).expect("it is drawn"))
    }

    fn selected(&mut self) -> String {
        let selection = self.selection();
        self.read(|_, cx| selection.read(cx).selected_text())
    }
}

#[test]
fn a_source_is_opened_with_the_mouse_and_the_keyboard_and_nothing_else_is() {
    let mut stage = open(HOSTILE, Kind::Chat, 700., 700.);
    let opened = Rc::new(RefCell::new(Vec::new()));
    let (seen, view) = (opened.clone(), stage.view.clone());
    let listening = stage.cx.update(|cx| {
        cx.subscribe(&view, move |_, MarkdownEvent::Opened(citation), _| {
            seen.borrow_mut().push(citation.clone())
        })
    });
    let labels = |stage: &mut Stage<Markdown>| {
        stage.on(|window, _| {
            let buttons = window.find_all_by_role(gpui_kit::Role::Button);
            buttons
                .iter()
                .filter_map(|button| button.label().map(str::to_owned))
                .collect::<Vec<_>>()
        })
    };
    assert_eq!(labels(&mut stage), ["Open Q4 Planning at 14:22", "Copy snippet"]);
    stage.on(|window, cx| window.click("source-E1-4-0", cx));
    assert_eq!(*opened.borrow(), planning());
    assert_eq!(stage.selected(), "", "a press on a source selects nothing");
    stage.on(|window, cx| window.focus_next(cx));
    stage.press("enter");
    assert_eq!(opened.borrow().len(), 2);

    // The words of the tags are only words.
    let at = stage.at(7, 4);
    stage.click(at, 1, false);
    let forged = stage.read(|view, _| view.document.texts[7].content.text.find("Forged").unwrap());
    let at = stage.at(7, forged + 2);
    stage.click(at, 2, false);
    assert_eq!((stage.selected().as_str(), opened.borrow().len()), ("Forged", 2));
    drop(listening);
}

#[test]
fn a_snippet_is_copied_and_says_so_for_a_moment() {
    let mut stage = open("```\nif a:\n\tb()\n```", Kind::Chat, 500., 300.);
    stage.on(|window, cx| window.click(("copy", 0usize), cx));
    assert_eq!(stage.copied().as_deref(), Some("if a:\n\tb()"));
    let said = |stage: &mut Stage<Markdown>| {
        stage.draw();
        stage.on(|window, _| window.find(("copy", 0usize)).label().map(str::to_owned))
    };
    assert_eq!(said(&mut stage).as_deref(), Some("Copied"));
    stage.cx.advance_clock(Duration::from_millis(1700));
    stage.cx.run_until_parked();
    assert_eq!(said(&mut stage).as_deref(), Some("Copy snippet"));
}

#[test]
fn a_selection_goes_over_all_blocks_and_ends_with_the_text() {
    let mut stage = open(
        "# One\n\n- two\n- three [E1]\n\n| a | b |\n|--|--|\n| c | d |",
        Kind::Chat,
        500.,
        400.,
    );
    let at = stage.at(0, 0);
    stage.click(at, 1, false);
    stage.press("secondary-a secondary-c");
    assert_eq!(stage.copied().as_deref(), Some("One\ntwo\nthree \na\tb\nc\td"));
    let before = stage.read(|view, _| view.document.clone());
    stage.act(|view, _, cx| view.set_text(view.text.clone(), planning(), cx));
    assert!(
        stage.read(|view, _| Rc::ptr_eq(&view.document, &before)),
        "the same text again is not read again"
    );
    stage.act(|view, _, cx| view.set_text("Short", planning(), cx));
    stage.draw();
    assert_eq!(stage.selected(), "");
}

#[test]
fn nothing_of_a_text_is_kept_when_it_is_closed() {
    let mut stage = open("a", Kind::Chat, 300., 200.);
    let before = stage.cx.update(|cx| cx.leak_detector_snapshot());
    for _ in 0..3 {
        let window = stage
            .cx
            .open_window(gpui_kit::size(gpui_kit::px(600.), gpui_kit::px(700.)), |_, cx| {
                gpui_kit::AppContext::new(cx, |cx| {
                    Markdown::new(PERSIAN.to_owned() + HOSTILE, planning(), Kind::Chat, cx)
                })
            });
        let window = window.unwrap().into();
        stage.cx.run_until_parked();
        let close = |_, window: &mut gpui_kit::Window, cx: &mut gpui_kit::App| {
            window.render_frame(cx);
            window.click("source-E1-1-0", cx);
            window.remove_window();
        };
        stage.cx.update_window(window, close).unwrap();
        stage.cx.run_until_parked();
    }
    stage.draw();
    stage.cx.update(|cx| cx.assert_no_new_leaks(&before));
}

#[test]
fn pictures_of_each_kind() {
    let english = "## Decisions

The beta **launches** on *4 December* [E1], and the ~~old~~ new `build-script.sh` stays. This line is long enough that it has to go on in the next one, with a source [E1] in it.

- First point
- Second point with more words than one line can hold, so that its second line stands under the first one and not under the mark
  1. An inner step
  2. Another one

> Alice said “قیمت ثابت است.” (The price is fixed.) and left.

| Topic | Owner | Due |
| --- | --- | --- |
| Beta | Alice [E1] | 4 December |
| Notes for the release | Bo | — |

```js
const marker = \"[E1]\"; // a line that is much too long for the narrow window of this picture, so it can be moved
return marker;
```

---

会議は来週の火曜日です。👩‍👩‍👧 Done.";
    for (name, text) in [
        ("english", english),
        ("persian", PERSIAN),
        ("persian-quotes", QUOTES),
        ("persian-speakers", SPEAKERS),
        ("hostile", HOSTILE),
    ] {
        for (kind, place) in [(Kind::Chat, "chat"), (Kind::Summary, "summary")] {
            let mut stage = open(text, kind, 620., 760.);
            stage.picture(&format!("markdown-{place}-{name}"));
            assert!(stage.read(|view, _| !view.document.blocks.is_empty()));
        }
    }
}

#[test]
fn virtualized_markdown_renders_only_visible_blocks_and_copies_whole_document() {
    let mut doc = String::new();
    for i in 0..300 {
        doc.push_str(&format!("## Section {i}\n\nParagraph number {i} with some words.\n\n"));
    }
    doc.push_str("| ColA | LongColumnHeaderB |\n|---|---|\n| x | y |\n");

    let mut stage = open(&doc, Kind::Summary, 600., 350.);
    let (total_blocks, drawn, has_shares) = stage.read(|view, cx| {
        let has_shares = view.document.blocks.iter().any(|b| match b {
            Block::Table { shares, .. } => shares.len() == 2 && shares[1] > shares[0],
            _ => false,
        });
        (
            view.document.blocks.len(),
            view.selection.read(cx).drawn_count(),
            has_shares,
        )
    });
    assert!(total_blocks > 500, "expected >500 blocks, got {total_blocks}");
    assert!(has_shares, "table shares should be precomputed in read.rs");
    assert!(
        (1..80).contains(&drawn),
        "virtualized Markdown should draw only visible blocks, drew {drawn}"
    );

    // Select all & copy covers offscreen blocks as well.
    let at = stage.at(0, 0);
    stage.click(at, 1, false);
    stage.press("secondary-a secondary-c");
    let copied = stage.copied().expect("copied text");
    assert!(copied.starts_with("Section 0"), "{copied:.40}");
    assert!(copied.contains("Section 299"), "offscreen blocks must be copied");
    assert!(
        copied.contains("ColA\tLongColumnHeaderB"),
        "offscreen table must be copied"
    );

    // Cross-block selection persists across scrolling.
    stage.click(gpui_kit::point(at.x - px(4.), at.y), 1, false);
    stage.act(|view, _, cx| {
        view.list().unwrap().scroll_by(px(3000.));
        cx.notify();
    });
    stage.draw();
    stage.click(gpui_kit::point(px(120.), px(150.)), 1, true);
    let selected = stage.selected();
    assert!(selected.starts_with("Section 0"), "{selected:.40}");
    assert!(selected.len() > 200, "selection should span scrolled blocks");
}

#[test]
fn streaming_coalesces_chunks_preserves_selection_and_borrows_clean_text() {
    use super::read::without_own_signs;
    use std::borrow::Cow;

    assert!(matches!(without_own_signs("clean text"), Cow::Borrowed(_)));
    assert!(matches!(without_own_signs("a\u{fffc}b"), Cow::Owned(ref s) if s == "ab"));

    let mut stage = open("First paragraph.\n\nSecond paragraph.", Kind::Chat, 500., 400.);
    let at = stage.at(0, 2);
    stage.click(at, 2, false);
    assert_eq!(stage.selected(), "First");

    let before = stage.read(|view, _| view.document.clone());
    // Stream several chunks rapidly within the coalesce window.
    for chunk in [
        "First paragraph.\n\nSecond paragraph.\n\n```js\nconst a = 1;",
        "First paragraph.\n\nSecond paragraph.\n\n```js\nconst a = 1;\nconst b = 2;\n```",
    ] {
        let chunk = chunk.to_owned();
        stage.act(|view, _, cx| view.stream_text(chunk, planning(), cx));
    }
    assert!(
        stage.read(|view, _| Rc::ptr_eq(&view.document, &before)),
        "rapid streaming chunks must coalesce before re-parsing"
    );
    assert_eq!(stage.selected(), "First");

    // After the coalesce window elapses, one parse runs and selection in untouched prefix stays intact.
    stage.cx.advance_clock(Duration::from_millis(150));
    stage.cx.run_until_parked();
    stage.draw();
    assert!(!stage.read(|view, _| Rc::ptr_eq(&view.document, &before)));
    assert_eq!(stage.selected(), "First", "streaming append should preserve selection");
    assert!(
        stage.read(|view, _| view.document.blocks.iter().any(|b| matches!(b, Block::Code { .. }))),
        "fenced code block should parse cleanly after coalesced flush"
    );

    // Unrelated replacement still clears selection.
    stage.act(|view, _, cx| view.set_text("Other", planning(), cx));
    stage.draw();
    assert_eq!(stage.selected(), "");
}

#[test]
fn streaming_append_preserves_scroll_position_past_block_zero() {
    let mut doc = String::new();
    for i in 0..40 {
        doc.push_str(&format!("Paragraph number {i} with enough words to take space.\n\n"));
    }
    let mut stage = open(&doc, Kind::Chat, 500., 250.);
    stage.act(|view, _, cx| {
        view.list().unwrap().scroll_by(px(600.));
        cx.notify();
    });
    stage.draw();
    let before = stage.read(|view, _| view.list().unwrap().logical_scroll_top());
    assert!(before.item_ix > 0, "expected scroll past block 0, got {before:?}");

    let appended = format!("{doc}Paragraph number 40 streamed at the end.");
    stage.act(|view, _, cx| view.stream_text(appended, planning(), cx));
    stage.cx.advance_clock(Duration::from_millis(150));
    stage.cx.run_until_parked();
    stage.draw();

    let after = stage.read(|view, _| view.list().unwrap().logical_scroll_top());
    assert_eq!(
        after.item_ix, before.item_ix,
        "streaming append must preserve scroll position instead of jumping back to block 0"
    );
}

#[test]
fn single_pass_container_direction_handles_checkboxes_ties_and_nesting() {
    for (md, expected) in [
        // Neutral checkbox item + Persian/English tie-break (first Persian wins).
        ("- [x] ۱۲\n- [ ] سلام\n- [x] hello", "ul(right p right, p right, p left)"),
        // First English then Persian tie-break (first English wins).
        ("- [ ] hello\n- [x] سلام", "ul(left p left, p right)"),
        // Neutral/code-only cells in a Persian table inherit right.
        (
            "| ۱۲ | `code` |\n|---|---|\n| سلام | ۳۴ |",
            "table(right cell right, cell right, cell right, cell right)",
        ),
        // Code block inside a Persian quote stays LTR.
        (
            "> سلام\n>\n> ```js\n> const x = 1;\n> ```",
            "quote(right p right; code left)",
        ),
    ] {
        assert_eq!(shape(&read(md, &[], Kind::Chat)), expected, "{md}");
    }
}
