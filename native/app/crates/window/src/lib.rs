//! What the person sees. This crate reaches no file, process or network; `clippy.toml` beside it refuses that.
mod already_open;
mod idle;
#[cfg(target_os = "macos")]
mod mac_layer;
mod main_window;
pub mod theme;

pub use already_open::{AlreadyOpen, Understood};
pub use idle::{Idle, QUIET};
pub use main_window::MainWindow;

use std::time::Duration;

use gpui_kit::{
    App, AppContext as _, Bounds, Entity, Pixels, QuitMode, Render, Size, TitlebarOptions, Window, WindowBounds,
    WindowOptions, base::input::CursorBlink, px, size,
};

use theme::{Look, Theme};

/// Shows the app and comes back when it has ended.
pub fn run() {
    start(size(px(1200.), px(800.)), |_, cx| cx.new(|_| MainWindow::new()));
}

/// The one thing that a refused start does: says so, and ends.
pub fn run_already_open() {
    start(size(px(420.), px(190.)), |window, cx| {
        let message = cx.new(|cx| AlreadyOpen::new(window, cx));
        cx.subscribe(&message, |_, _: &Understood, cx| cx.quit()).detach();
        message
    });
}

/// What every window of the app needs before it opens.
pub fn prepare(cx: &mut App) {
    gpui_kit::init(cx);
    Theme::show(Look::of(cx.window_appearance(), false), cx);
    // A caret that blinks for ever makes the Mac hold about 120 MB for drawing, for as long as a field has the focus.
    // It has to be this theme: the one in `base` is made anew from it at every change of the look.
    gpui_kit::component::Theme::update(cx, |kit| {
        kit.cursor_blink = CursorBlink::blinking(Duration::from_millis(500)).with_idle_timeout(Duration::from_secs(10));
    });
}

/// Changes the look whenever the system changes its own.
fn follow_the_system(window: &Window) {
    window
        .observe_window_appearance(|window, cx| Theme::show(Look::of(window.appearance(), false), cx))
        .detach();
}

fn start<V: Render>(size: Size<Pixels>, build: impl FnOnce(&mut Window, &mut App) -> Entity<V> + 'static) {
    gpui_kit::application().run(move |cx| {
        prepare(cx);
        // Until the tray icon is there, an app without a window could not be reached any more.
        cx.set_quit_mode(QuitMode::LastWindowClosed);
        let options = WindowOptions {
            window_bounds: Some(WindowBounds::Windowed(Bounds::centered(None, size, cx))),
            titlebar: Some(TitlebarOptions {
                title: Some("AvaNevis".into()),
                ..Default::default()
            }),
            ..Default::default()
        };
        let opening = gpui_kit::open_window(options, cx, |window, cx| {
            follow_the_system(window);
            build(window, cx)
        });
        cx.spawn(async move |cx| {
            let opened = opening.await;
            cx.update(|cx| match opened {
                Ok((_window, _)) => {
                    #[cfg(target_os = "macos")]
                    let _ = _window.update(cx, |_, window, _| mac_layer::keep_two_copies(window));
                    cx.activate(true);
                }
                Err(error) => {
                    eprintln!("The window could not be opened: {error:#}");
                    cx.quit();
                }
            });
        })
        .detach();
    });
}
