//! What the person sees. This crate reaches no file, process or network; `clippy.toml` beside it refuses that.
pub mod fonts;
mod host;
mod idle;
#[cfg(target_os = "macos")]
mod mac_layer;
mod main_window;
pub mod markdown;
mod notice;
#[cfg(test)]
mod stage;
pub mod text;
pub mod theme;

pub use host::{Event, Host, Quit, SILENCE};
pub use idle::{Idle, QUIET};
pub use main_window::MainWindow;
pub use notice::{Notice, Understood};

use std::{pin::pin, rc::Rc, time::Duration};

use avanevis_core::backend::{Backend, Heard, Tell, WindowEvent};
use futures::{
    Stream, StreamExt as _,
    channel::mpsc::UnboundedReceiver,
    future::{Either, select},
    stream,
};
use gpui_kit::{
    App, AppContext as _, AsyncApp, Bounds, Entity, Pixels, QuitMode, Render, Size, TitlebarOptions, Window,
    WindowBounds, WindowOptions, base::input::CursorBlink, px, size,
};

use theme::{Look, Theme};

const MAIN: Size<Pixels> = size(px(1200.), px(800.));
const NOTICE: Size<Pixels> = size(px(420.), px(190.));

/// How long the start may take before the window says that it does not work. It waits three seconds for another app that
/// is closing, and a slow disk or a virus scanner can take many more.
pub const START_LIMIT: Duration = Duration::from_secs(60);

/// Shows the app and comes back when it has ended. `heard` is what the started `backend` says.
pub fn run(backend: Rc<dyn Backend>, mut heard: UnboundedReceiver<Heard>) {
    let application = gpui_kit::application();
    let reopened = backend.clone();
    application.on_reopen(move |_| reopened.tell(WindowEvent::Reopen {}));
    application.run(move |cx| {
        prepare(cx);
        cx.spawn(
            async move |cx| match first_word_in_time(&*backend, &mut heard, cx).await {
                FirstWord::Started(early) => {
                    let heard = stream::iter(early).chain(heard);
                    open(MAIN, cx, |window, cx| main_window(backend, heard, window, cx)).await;
                }
                FirstWord::AlreadyOpen => open(NOTICE, cx, already_open).await,
                FirstWord::Failed(reason) => open(NOTICE, cx, |window, cx| not_started(reason, window, cx)).await,
            },
        )
        .detach();
    });
}

/// For an old version that has the library: it is found before anything is started.
pub fn run_already_open() {
    run_notice(already_open);
}

/// For a start that fails before there is anything to ask.
pub fn run_not_started(reason: &'static str) {
    run_notice(|window, cx| not_started(reason.into(), window, cx));
}

/// The window of the app, as `run` opens it.
pub fn main_window(
    backend: Rc<dyn Backend>,
    heard: impl Stream<Item = Heard> + Unpin + 'static,
    window: &mut Window,
    cx: &mut App,
) -> Entity<MainWindow> {
    host::bind_quit(cx);
    let host = Host::new(backend, heard, window, cx);
    cx.new(|cx| MainWindow::new(host, cx))
}

#[derive(Debug, PartialEq)]
pub enum FirstWord {
    /// With what was heard before it.
    Started(Vec<Heard>),
    AlreadyOpen,
    /// Why, in words for the person.
    Failed(String),
}

/// Waits until it is clear which window to open.
pub async fn first_word(heard: &mut (impl Stream<Item = Heard> + Unpin)) -> FirstWord {
    let mut early = Vec::new();
    let mut reason = None;
    while let Some(what) = heard.next().await {
        match what {
            Heard::Tell(Tell::Started {}) => return FirstWord::Started(early),
            Heard::Tell(Tell::AlreadyOpen {}) => return FirstWord::AlreadyOpen,
            Heard::Tell(Tell::Refused { message }) => reason = Some(message),
            Heard::Tell(Tell::Message { title, text }) => reason = Some(format!("{title}\n{text}")),
            Heard::Gone { code, problem } => {
                return FirstWord::Failed(reason.unwrap_or_else(|| host::gone_text(code, problem)));
            }
            other => early.push(other),
        }
    }
    FirstWord::Failed(reason.unwrap_or_else(|| host::gone_text(None, None)))
}

/// As [`first_word`], but one that says nothing within [`START_LIMIT`] is ended.
pub async fn first_word_in_time(
    backend: &dyn Backend,
    heard: &mut (impl Stream<Item = Heard> + Unpin),
    cx: &AsyncApp,
) -> FirstWord {
    let limit = cx.background_executor().timer(START_LIMIT);
    match select(pin!(first_word(heard)), limit).await {
        Either::Left((word, _)) => word,
        Either::Right(_) => {
            backend.end();
            FirstWord::Failed(host::NO_ANSWER.into())
        }
    }
}

fn already_open(window: &mut Window, cx: &mut App) -> Entity<Notice> {
    let notice = cx.new(|cx| Notice::already_open(window, cx));
    quit_when_understood(&notice, cx);
    notice
}

fn not_started(reason: String, window: &mut Window, cx: &mut App) -> Entity<Notice> {
    let notice = cx.new(|cx| Notice::new("AvaNevis could not start", reason, window, cx));
    quit_when_understood(&notice, cx);
    notice
}

fn quit_when_understood(notice: &Entity<Notice>, cx: &mut App) {
    cx.subscribe(notice, |_, _: &Understood, cx| cx.quit()).detach();
}

fn run_notice(build: impl FnOnce(&mut Window, &mut App) -> Entity<Notice> + 'static) {
    gpui_kit::application().run(move |cx| {
        prepare(cx);
        cx.spawn(async move |cx| open(NOTICE, cx, build).await).detach();
    });
}

/// What every window of the app needs before it opens.
pub fn prepare(cx: &mut App) {
    gpui_kit::init(cx);
    fonts::load(cx);
    text::bind_keys(cx);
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

async fn open<V: Render>(
    size: Size<Pixels>,
    cx: &mut AsyncApp,
    build: impl FnOnce(&mut Window, &mut App) -> Entity<V> + 'static,
) {
    let opening = cx.update(|cx| {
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
        gpui_kit::open_window(options, cx, |window, cx| {
            follow_the_system(window);
            build(window, cx)
        })
    });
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
}
