//! gpui-trial <library folder> [--light] [--maximized] [--script] [--background]   a window
//! gpui-trial <library folder> --sound <file> [seconds to play]                    plays without a window, silent
//! gpui-trial <library folder> --pictures <folder>                                 draws and checks without a window
#[cfg(not(feature = "kit"))]
mod input;
mod library;
#[cfg(feature = "pictures")]
mod pictures;
mod player;
#[cfg(not(feature = "kit"))]
mod select;
#[cfg(target_os = "macos")]
mod spare;
#[cfg(target_os = "macos")]
mod meters;
mod theme;
mod view;

use std::{borrow::Cow, path::PathBuf, time::Duration};

use anyhow::Result;
use gpui::{
    App, AppContext as _, AssetSource, Bounds, Entity, SharedString, TitlebarOptions, Window,
    WindowBounds, WindowOptions, px, size,
};

use view::Library;

pub struct Assets;

macro_rules! icons { ($($name:literal),*) => { [$(($name, include_bytes!(concat!("../icons/", $name)) as &[u8])),*] } }

impl AssetSource for Assets {
    fn load(&self, path: &str) -> Result<Option<Cow<'static, [u8]>>> {
        let icons = icons![
            "record.svg",
            "library.svg",
            "chat.svg",
            "import.svg",
            "search.svg",
            "play.svg",
            "pause.svg",
            "volume.svg",
            "rename.svg",
            "delete.svg"
        ];
        Ok(icons
            .iter()
            .find(|(name, _)| *name == path)
            .map(|(_, bytes)| Cow::Borrowed(*bytes)))
    }
    fn list(&self, _: &str) -> Result<Vec<SharedString>> {
        Ok(Vec::new())
    }
}

pub fn prepare(light: bool, cx: &mut App) -> Result<()> {
    cx.text_system().add_fonts(vec![
        Cow::Borrowed(include_bytes!("../fonts/CascadiaMono-400.ttf") as &[u8]),
        Cow::Borrowed(include_bytes!("../fonts/CascadiaMono-600.ttf")),
        Cow::Borrowed(include_bytes!("../fonts/Vazirmatn-400.ttf")),
        Cow::Borrowed(include_bytes!("../fonts/Vazirmatn-600.ttf")),
    ])?;
    let colours = if light { theme::light() } else { theme::dark() };
    cx.set_global(colours);
    #[cfg(not(feature = "kit"))]
    {
        input::bind_keys(cx);
        select::bind_keys(cx);
    }
    #[cfg(feature = "kit")]
    {
        use gpui_component::{Theme, ThemeMode};
        gpui_component::init(cx);
        Theme::change(
            if light {
                ThemeMode::Light
            } else {
                ThemeMode::Dark
            },
            None,
            cx,
        );
        Theme::update(cx, |theme| {
            theme.colors.background = colours.card.into();
            theme.colors.foreground = colours.text.into();
            theme.colors.muted_foreground = colours.text3.into();
            theme.colors.selection = colours.selection.into();
            theme.colors.caret = colours.accent.into();
        });
    }
    Ok(())
}

/// Our own scroll bar: a press or a drag puts the middle of the thumb under the mouse.
#[cfg(not(feature = "kit"))]
pub fn scrollbar(
    at: gpui::Pixels,
    max: gpui::Pixels,
    view: Bounds<gpui::Pixels>,
    t: theme::Theme,
    go: impl Fn(gpui::Pixels, &mut App) + 'static,
) -> gpui::AnyElement {
    use gpui::prelude::*;
    let height = view.size.height;
    if max <= px(0.) || height <= px(0.) {
        return gpui::div().into_any_element();
    }
    let thumb = (height * (height / (height + max))).max(px(28.));
    let top = (height - thumb) * (at / max).clamp(0., 1.);
    let go = std::rc::Rc::new(move |y: gpui::Pixels, window: &mut Window, cx: &mut App| {
        go(
            max * ((y - view.top() - thumb / 2.) / (height - thumb)).clamp(0., 1.),
            cx,
        );
        window.refresh();
    });
    let drag = go.clone();
    gpui::div()
        .id("bar")
        .size_full()
        .relative()
        .on_mouse_down(gpui::MouseButton::Left, move |e, window, cx| {
            go(e.position.y, window, cx)
        })
        .on_mouse_move(move |e, window, cx| {
            if e.pressed_button == Some(gpui::MouseButton::Left) {
                drag(e.position.y, window, cx)
            }
        })
        .child(
            gpui::div()
                .absolute()
                .top(top)
                .left(px(2.))
                .w(px(6.))
                .h(thumb)
                .rounded_full()
                .bg(t.hairline_strong),
        )
        .into_any_element()
}

#[cfg(not(feature = "kit"))]
pub type Root = Library;
#[cfg(feature = "kit")]
pub type Root = gpui_component::Root;

/// What a window shows, and the screen in it.
pub fn root(library: Entity<Library>, window: &mut Window, cx: &mut App) -> Entity<Root> {
    #[cfg(not(feature = "kit"))]
    return {
        let _ = (window, cx);
        library
    };
    #[cfg(feature = "kit")]
    return cx.new(|cx| gpui_component::Root::new(library, window, cx));
}

fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let has = |flag: &str| args.iter().any(|arg| arg == flag);
    let after = |flag: &str, n: usize| {
        args.iter()
            .position(|arg| arg == flag)
            .and_then(|i| args.get(i + n))
    };
    #[cfg(target_os = "macos")]
    if has("--meters") {
        meters::run();
        return Ok(());
    }
    let folder = PathBuf::from(args.first().expect("the folder of the library"));
    let ffmpeg = PathBuf::from(std::env::var("TRIAL_FFMPEG").unwrap_or("ffmpeg".into()));
    if let Some(file) = after("--sound", 1) {
        return sound(
            ffmpeg,
            file.into(),
            after("--sound", 2)
                .and_then(|s| s.parse().ok())
                .unwrap_or(0),
        );
    }
    #[cfg(feature = "pictures")]
    if let Some(out) = after("--pictures", 1) {
        return pictures::run(&folder, out.into(), ffmpeg);
    }
    let (light, maximized, script, background) = (
        has("--light"),
        has("--maximized"),
        has("--script"),
        has("--background"),
    );
    let measure = has("--measure");
    let recordings = library::load(&folder)?;
    gpui_platform::application()
        .with_assets(Assets)
        .run(move |cx| {
            prepare(light, cx).expect("fonts");
            cx.on_window_closed(|cx, _| cx.quit()).detach();
            let bounds = Bounds::centered(None, size(px(1200.), px(800.)), cx);
            let options = WindowOptions {
                window_bounds: Some(if maximized {
                    WindowBounds::Maximized(bounds)
                } else {
                    WindowBounds::Windowed(bounds)
                }),
                titlebar: Some(TitlebarOptions {
                    title: Some("AvaNevis GPUI trial".into()),
                    ..Default::default()
                }),
                focus: !background,
                ..Default::default()
            };
            let slot = std::rc::Rc::new(std::cell::RefCell::new(None));
            let keep = slot.clone();
            let build = move |window: &mut gpui::Window, cx: &mut App| {
                let view = cx.new(|cx| Library::new(recordings, ffmpeg, window, cx));
                *keep.borrow_mut() = Some(view.clone());
                root(view, window, cx)
            };
            #[cfg(feature = "driver")]
            let opening = {
                let opening = gpui_kit::open_window(options, cx, build);
                cx.spawn(async move |_| opening.await.map(|(window, _)| window))
            };
            #[cfg(not(feature = "driver"))]
            let opening = cx.open_window(options, build);
            cx.spawn(async move |cx| {
                let window = opening.await.expect("a window");
                let library = slot.borrow_mut().take().expect("the screen");
                cx.update(|cx| {
                    if !background {
                        cx.activate(true);
                    }
                    #[cfg(target_os = "macos")]
                    if let Some(count) = number("TRIAL_COPIES") {
                        let _ = window.update(cx, |_, window, _| spare::keep_copies(window, count as usize));
                    }
                    #[cfg(target_os = "macos")]
                    if measure {
                        let idle = library.read(cx).idle.clone();
                        run_measure(library.clone(), idle, window.into(), cx);
                    }
                    if script {
                        #[allow(clippy::useless_conversion)] // the driver already gives this type
                        run_script(library, window.into(), cx);
                    }
                });
            })
            .detach();
        });
    Ok(())
}

pub fn number(name: &str) -> Option<f64> {
    std::env::var(name).ok()?.parse().ok()
}

/// One minute: opened, scrolled a frame at a time, a clock that ticks, and idle again. `measure.py` reads the words.
#[cfg(target_os = "macos")]
fn run_measure(library: Entity<Library>, idle: spare::Idle, window: gpui::AnyWindowHandle, cx: &mut App) {
    use std::time::Instant;
    cx.spawn(async move |cx| {
        let timer = cx.background_executor().clone();
        let wait = async |ms| timer.timer(Duration::from_millis(ms)).await;
        let report = |name: &str, idle: &spare::Idle| {
            let frames = std::mem::take(&mut *idle.frames.borrow_mut());
            let mut gaps: Vec<f64> = frames.windows(2).map(|p| (p[1] - p[0]).as_secs_f64() * 1000.).collect();
            gaps.sort_by(f64::total_cmp);
            let at = |q: f64| gaps.get(((gaps.len() as f64 - 1.) * q) as usize).copied().unwrap_or(0.);
            println!("frames {name}: {} p50 {:.1} p95 {:.1} p99 {:.1} max {:.1} ms, over 12 ms: {}", gaps.len(),
                at(0.5), at(0.95), at(0.99), at(1.), gaps.iter().filter(|g| **g > 12.).count());
        };
        println!("read starting");
        wait(12_000).await;
        println!("read opened");
        wait(1000).await;
        let _ = window.update(cx, |_, _, cx| library.update(cx, |l, cx| { l.open(0, cx); cx.notify(); }));
        wait(1500).await;
        for (name, page) in [("list", false), ("transcript", true)] {
            idle.frames.borrow_mut().clear();
            let (end, step) = (Instant::now() + Duration::from_secs(4), std::rc::Rc::new(std::cell::Cell::new(0usize)));
            while Instant::now() < end {
                let (tell, told) = futures_channel::oneshot::channel::<()>();
                let (library, step) = (library.clone(), step.clone());
                let _ = window.update(cx, |_, window, _| window.on_next_frame(move |_, cx| {
                    step.set(step.get() + 1);
                    library.update(cx, |l, cx| {
                        if page {
                            l.page.scroll_to(gpui::ListOffset { item_ix: step.get() / 2 % l.blocks.len().max(1), offset_in_item: px((step.get() % 2) as f32 * 20.) });
                        } else {
                            l.rows.scroll_to_item(step.get() * 2, gpui::ScrollStrategy::Top);
                        }
                        cx.notify();
                    });
                    let _ = tell.send(());
                }));
                let _ = told.await;
            }
            report(name, &idle);
        }
        println!("read scrolling");
        wait(14_000).await;
        println!("read idle");
        wait(1000).await;
        for _ in 0..3 {
            idle.frames.borrow_mut().clear();
            let start = Instant::now();
            let _ = window.update(cx, |_, _, cx| library.update(cx, |_, cx| cx.notify()));
            wait(200).await;
            let first = idle.frames.borrow().first().map(|f| (*f - start).as_secs_f64() * 1000.).unwrap_or(-1.);
            println!("first frame after idle: {first:.1} ms");
            wait(5000).await;
        }
        for i in 0..8 {
            let _ = window.update(cx, |_, _, cx| library.update(cx, |_, cx| cx.notify()));
            wait(1000).await;
            if i == 6 { println!("read ticking"); }
        }
        wait(14_000).await;
        println!("read end");
        wait(1500).await;
        cx.update(|cx| cx.quit());
    })
    .detach();
}

/// The steps of a memory run. `measure.py` reads the words and looks at the process after each.
fn run_script(library: Entity<Library>, window: gpui::AnyWindowHandle, cx: &mut App) {
    cx.spawn(async move |cx| {
        let timer = cx.background_executor().clone();
        let wait = async |ms| timer.timer(Duration::from_millis(ms)).await;
        let mut step = |f: &dyn Fn(&mut Library, &mut gpui::Context<Library>)| {
            let _ = window.update(cx, |_, _, cx| {
                library.update(cx, |l, cx| {
                    f(l, cx);
                    cx.notify();
                })
            });
        };
        wait(8000).await;
        println!("opened");
        wait(8000).await;
        step(&|l, cx| l.open(0, cx));
        wait(8000).await;
        println!("transcript");
        wait(8000).await;
        for i in 0..250 {
            step(&|l, _| l.rows.scroll_to_item(i * 8, gpui::ScrollStrategy::Top));
            wait(16).await;
        }
        for i in 0..600 {
            step(&|l, _| {
                l.page.scroll_to(gpui::ListOffset {
                    item_ix: i * l.blocks.len() / 600,
                    offset_in_item: px(0.),
                })
            });
            wait(16).await;
        }
        wait(5000).await;
        println!("scrolled");
        wait(600_000).await;
        println!("ten minutes");
        wait(15_000).await;
        cx.update(|cx| cx.quit());
    })
    .detach();
}

/// Real playing to the real sound card with the volume at zero, and the pitch of the file as the proof of the place.
fn sound(ffmpeg: PathBuf, file: PathBuf, seconds: u64) -> Result<()> {
    let mut player = player::Player::new(ffmpeg, &file);
    player.set_volume(0.);
    let mut check = |name: &str, want: f64, speed: f64| -> Result<()> {
        player.pause();
        player.set_speed(speed)?;
        player.seek(want)?;
        player.play()?;
        std::thread::sleep(Duration::from_millis(1800));
        let (first, pid, pitch) = player.facts().expect("no sound came");
        // The tapped second covers `speed` seconds of the file, so its middle lies speed / 2 after the start.
        let heard = (pitch.unwrap_or(0.) - 300.) * 10. - speed / 2.;
        println!(
            "{name:<28} want {want:>8.1} s  heard {heard:>8.1} s  first sound {first:>5.0} ms  shows {:>8.1} s  ffmpeg {pid}",
            player.position()
        );
        Ok(())
    };
    check("start", 0., 1.)?;
    check("middle", 5400., 1.)?;
    check("near the end", 10_700., 1.)?;
    check("back", 61.5, 1.)?;
    check("speaker sample", 7_303.2, 1.)?;
    check("back to the old place", 63.3, 1.)?;
    check("speed 1.5", 5400., 1.5)?;
    check("speed 2", 5400., 2.)?;
    check("speed 0.75", 5400., 0.75)?;
    if seconds > 0 {
        player.set_speed(1.)?;
        println!("playing for {seconds} s, process {}", std::process::id());
        std::thread::sleep(Duration::from_secs(seconds));
    }
    player.pause();
    println!("paused: the file is free");
    std::thread::sleep(Duration::from_secs(3));
    Ok(())
}
