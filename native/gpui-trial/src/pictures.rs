//! Draws the screen without a window and checks the text, with the clicks and keys that a person would make.
use std::{
    path::{Path, PathBuf},
    sync::Arc,
};

use anyhow::Result;
use gpui::{
    AnyWindowHandle, AppContext as _, Entity, EntityInputHandler as _, HeadlessAppContext,
    Modifiers, MouseButton, MouseDownEvent, MouseMoveEvent, MouseUpEvent, Pixels, PlatformInput,
    Point, ScrollDelta, ScrollEvent, point, px, size,
};

use crate::{
    Assets, library, prepare, root,
    view::{Library, Tab},
};

struct Stage {
    cx: HeadlessAppContext,
    window: AnyWindowHandle,
    library: Entity<Library>,
    out: PathBuf,
}

impl Stage {
    fn new(folder: &Path, out: &Path, ffmpeg: &Path, light: bool, width: f32) -> Result<Self> {
        let text = gpui_platform::current_platform(true).text_system();
        let mut cx = HeadlessAppContext::with_platform(
            text,
            Arc::new(Assets),
            gpui_platform::current_headless_renderer,
        );
        cx.allow_parking();
        cx.update(|cx| prepare(light, cx))?;
        let recordings = library::load(folder)?;
        let mut library = None;
        let window = cx.open_window(size(px(width), px(800.)), |window, cx| {
            let view = cx.new(|cx| Library::new(recordings, ffmpeg.to_path_buf(), window, cx));
            library = Some(view.clone());
            root(view, window, cx)
        })?;
        let window: AnyWindowHandle = window.into();
        cx.simulate_window_scale_factor_change(window, 2.);
        let mut stage = Self {
            cx,
            window,
            library: library.expect("the screen"),
            out: out.to_path_buf(),
        };
        stage.draw();
        Ok(stage)
    }

    fn draw(&mut self) {
        for _ in 0..3 {
            self.cx.run_until_parked();
            let _ = self.cx.update_window(self.window, |_, window, cx| {
                window.refresh();
                window.draw(cx).clear(cx);
            });
        }
    }

    fn shot(&mut self, name: &str) -> Result<()> {
        self.draw();
        let image = self.cx.capture_screenshot(self.window)?;
        image.save(self.out.join(format!("{name}.png")))?;
        println!("picture {name}.png {}x{}", image.width(), image.height());
        Ok(())
    }

    fn act(&mut self, f: impl FnOnce(&mut Library, &mut gpui::Context<Library>)) {
        let library = self.library.clone();
        let _ = self.cx.update_window(self.window, |_, _, cx| {
            library.update(cx, |l, cx| {
                f(l, cx);
                cx.notify();
            })
        });
        self.draw();
    }

    fn send(&mut self, event: PlatformInput) {
        let _ = self.cx.update_window(self.window, |_, window, cx| {
            window.dispatch_event(event, cx);
        });
        self.draw();
    }

    fn down(&mut self, at: Point<Pixels>) {
        self.send(PlatformInput::MouseMove(MouseMoveEvent {
            position: at,
            pressed_button: None,
            modifiers: Modifiers::default(),
        }));
        self.send(PlatformInput::MouseDown(MouseDownEvent {
            button: MouseButton::Left,
            position: at,
            modifiers: Modifiers::default(),
            click_count: 1,
            first_mouse: false,
        }));
    }

    fn drag(&mut self, at: Point<Pixels>) {
        self.send(PlatformInput::MouseMove(MouseMoveEvent {
            position: at,
            pressed_button: Some(MouseButton::Left),
            modifiers: Modifiers::default(),
        }));
    }

    fn up(&mut self, at: Point<Pixels>) {
        self.send(PlatformInput::MouseUp(MouseUpEvent {
            button: MouseButton::Left,
            position: at,
            modifiers: Modifiers::default(),
            click_count: 1,
        }));
    }

    fn wheel(&mut self, at: Point<Pixels>, by: f32) {
        self.send(PlatformInput::Scroll(ScrollEvent {
            position: at,
            delta: ScrollDelta::Pixels(point(px(0.), px(by))),
            modifiers: Modifiers::default(),
            touch_phase: gpui::TouchPhase::Moved,
            source: gpui::ScrollSource::default(),
        }));
    }

    fn key(&mut self, key: &'static str) {
        let key = gpui::Keystroke::parse(key).expect("a key");
        let _ = self.cx.update_window(self.window, |_, window, cx| {
            window.dispatch_keystroke(key, cx);
        });
        self.draw();
    }

    fn copied(&mut self) -> String {
        self.cx
            .update(|cx| cx.write_to_clipboard(gpui::ClipboardItem::new_string("nothing".into())));
        self.key("cmd-c");
        self.cx
            .update(|cx| cx.read_from_clipboard())
            .and_then(|item| item.text())
            .unwrap_or_default()
    }
}

/// The left edge of the text of the page, and a place on a line of it.
const LEFT: f32 = 56. + 16. + 340. + 12. + 25.;

pub fn run(folder: &Path, out: PathBuf, ffmpeg: PathBuf) -> Result<()> {
    std::fs::create_dir_all(&out)?;
    for light in [false, true] {
        let look = if light { "light" } else { "dark" };
        let mut stage = Stage::new(folder, &out, &ffmpeg, light, 1200.)?;
        stage.shot(&format!("{look}-closed"))?;
        stage.act(|l, cx| l.open(0, cx));
        stage.shot(&format!("{look}-transcript"))?;
        stage.act(|l, cx| l.show(Tab::Summary, cx));
        stage.shot(&format!("{look}-summary"))?;
    }
    let mut stage = Stage::new(folder, &out, &ffmpeg, false, 1200.)?;
    let times: Vec<f64> = (0..30)
        .map(|_| {
            let start = std::time::Instant::now();
            let _ = stage.cx.update_window(stage.window, |_, window, cx| {
                window.refresh();
                window.draw(cx).clear(cx);
            });
            start.elapsed().as_secs_f64() * 1000.
        })
        .collect();
    println!(
        "one whole frame, without the graphics card: {:.1} ms",
        times.iter().sum::<f64>() / 30.
    );

    // Transcript: a drag over several paragraphs.
    stage.act(|l, cx| l.open(0, cx));
    stage.down(point(px(LEFT + 1.), px(300.)));
    stage.drag(point(px(LEFT + 200.), px(420.)));
    stage.drag(point(px(LEFT + 200.), px(600.)));
    stage.shot("selected")?;
    stage.up(point(px(LEFT + 200.), px(600.)));
    println!("--- copied from the transcript\n{}", stage.copied());

    // The same, and then the wheel takes the start out of view.
    for _ in 0..20 {
        stage.wheel(point(px(LEFT + 200.), px(500.)), -100.);
    }
    println!(
        "--- copied after the start left the page: {} bytes",
        stage.copied().len()
    );
    stage.act(|l, _| {
        l.page.scroll_to(gpui::ListOffset {
            item_ix: 1000,
            offset_in_item: px(0.),
        })
    });
    println!(
        "--- copied after a jump of 1,000 paragraphs: {} bytes",
        stage.copied().len()
    );

    // A Persian paragraph: the text starts at its right edge.
    let persian = stage.library.read_with(&stage.cx, |l, _| {
        l.blocks
            .iter()
            .position(|b| b.rtl && b.text.len() > 60 && b.text.len() < 130)
    });
    if let Some(index) = persian {
        stage.act(move |l, _| {
            l.page.scroll_to(gpui::ListOffset {
                item_ix: index,
                offset_in_item: px(0.),
            })
        });
        let (bounds, text) = stage.library.read_with(&stage.cx, |l, _| {
            (l.page.bounds_for_item(index), l.blocks[index].text.clone())
        });
        let bounds = bounds.expect("drawn");
        let y = bounds.top() + px(32.);
        let edge = if std::env::var_os("TRIAL_LEFT").is_some() {
            px(LEFT + 256.)
        } else {
            bounds.right() - px(25.)
        };
        stage.down(point(edge, y));
        stage.drag(point(edge - px(125.), y));
        stage.shot("selected-persian")?;
        stage.up(point(edge - px(125.), y));
        let copied = stage.copied();
        println!(
            "--- Persian, 125 px from the right edge: {}\n text {text}\n copy {copied}",
            if !copied.is_empty() && text.starts_with(&copied) {
                "RIGHT"
            } else {
                "WRONG"
            }
        );
    }

    stage.act(|l, cx| l.show(Tab::Summary, cx));
    stage.down(point(px(LEFT + 60.), px(330.)));
    stage.drag(point(px(LEFT + 100.), px(400.)));
    stage.drag(point(px(LEFT + 200.), px(500.)));
    stage.shot("selected-summary")?;
    stage.up(point(px(LEFT + 200.), px(500.)));
    println!("--- copied from the summary\n{}", stage.copied());

    // Persian in the summary, which GPUI Kit does not set to the right edge.
    let (right, y) = if cfg!(feature = "kit") {
        (943., 517.)
    } else {
        (1158., 529.)
    };
    stage.down(point(px(right - 1.), px(y)));
    stage.drag(point(px(right - 100.), px(y)));
    stage.shot("selected-summary-persian")?;
    stage.up(point(px(right - 100.), px(y)));
    println!("--- Persian in the summary: {}", stage.copied());

    // An input method: marked text that changes, and then the word that was chosen.
    let field = point(px(56. + 16. + 60.), px(55. + 16. + 44. + 16.));
    stage.down(field);
    stage.up(field);
    for (marked, text) in [
        (true, "に"),
        (true, "にほ"),
        (true, "にほん"),
        (false, "日本"),
        (false, " جلسه بعد"),
        (true, "か"),
    ] {
        let search = stage.library.read_with(&stage.cx, |l, _| l.search.clone());
        let _ = stage.cx.update_window(stage.window, |_, window, cx| {
            search.update(cx, |field, cx| {
                if marked {
                    field.replace_and_mark_text_in_range(None, text, None, window, cx)
                } else {
                    field.replace_text_in_range(None, text, window, cx)
                }
            })
        });
        stage.draw();
        let library = stage.library.clone();
        let holds = stage.cx.update(|cx| library.read(cx).query(cx));
        println!(
            "input method, {} {text:?}: the field holds {holds:?}",
            if marked { "marks" } else { "writes" }
        );
    }
    stage.shot("typed")?;
    for key in ["backspace", "left", "left", "backspace"] {
        stage.key(key);
    }
    let library = stage.library.clone();
    println!(
        "after backspace, left, left, backspace: {:?}",
        stage.cx.update(|cx| library.read(cx).query(cx))
    );

    stage.key("cmd-a");
    let search = stage.library.read_with(&stage.cx, |l, _| l.search.clone());
    let _ = stage.cx.update_window(stage.window, |_, window, cx| {
        search.update(cx, |field, cx| {
            field.replace_text_in_range(None, "مریم", window, cx)
        })
    });
    stage.shot("search-persian")?;
    // A press at the right edge of the Persian word is its start, one at the left edge its end.
    let left = if cfg!(feature = "kit") { 126. } else { 116. };
    for (edge, name) in [(left + 24., "right"), (left + 1., "left")] {
        stage.down(point(px(edge), field.y));
        stage.up(point(px(edge), field.y));
        let _ = stage.cx.update_window(stage.window, |_, window, cx| {
            search.update(cx, |field, cx| {
                field.replace_text_in_range(None, "X", window, cx)
            })
        });
        let library = stage.library.clone();
        println!(
            "X written at the {name} edge of مریم: {:?}",
            stage.cx.update(|cx| library.read(cx).query(cx))
        );
        stage.key("backspace");
    }
    stage.shot("persian-caret")?;
    println!(
        "rows that hold مریم: {}",
        stage.library.read_with(&stage.cx, |l, _| l.shown.len())
    );
    Ok(())
}
