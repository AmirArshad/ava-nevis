//! Lets go of memory while the window shows a picture that does not change.
use std::{
    cell::Cell,
    rc::Rc,
    time::{Duration, Instant},
};

use gpui_kit::{App, IntoElement, Task, Window, canvas, prelude::*};

/// After fast input GPUI goes on presenting for one second without painting, so this has to be longer.
pub const QUIET: Duration = Duration::from_secs(3);

/// Runs `let_go` once after every spell of drawing. The root view of each window has one of its own and puts
/// [`Idle::watch`] into each of its frames, outside of everything that is `cached()`. It does not see an SVG with a timed
/// transformation, which GPUI moves without painting: this app uses none.
#[derive(Clone)]
pub struct Idle {
    let_go: Rc<dyn Fn(&Window)>,
    /// When the last frame was painted, by the clock of the executor.
    last: Rc<Cell<Instant>>,
    waiting: Rc<Cell<Option<Task<()>>>>,
    is_waiting: Rc<Cell<bool>>,
}

impl Idle {
    pub fn new(let_go: impl Fn(&Window) + 'static) -> Self {
        Self {
            let_go: Rc::new(let_go),
            last: Rc::new(Cell::new(Instant::now())),
            waiting: Rc::default(),
            is_waiting: Rc::default(),
        }
    }

    /// Takes no room and draws nothing. It is painted in every frame, and that is the sign.
    pub fn watch(&self) -> impl IntoElement {
        let this = self.clone();
        canvas(|_, _, _| (), move |_, (), window, cx| this.painted(window, cx)).absolute()
    }

    fn painted(&self, window: &Window, cx: &App) {
        self.last.set(cx.background_executor().now());
        if self.is_waiting.replace(true) {
            return;
        }
        let (this, window) = (self.clone(), window.window_handle());
        self.waiting.set(Some(cx.spawn(async move |cx| {
            let clock = cx.background_executor().clone();
            loop {
                let rest = QUIET.saturating_sub(clock.now().duration_since(this.last.get()));
                if rest.is_zero() {
                    break;
                }
                clock.timer(rest).await;
            }
            this.is_waiting.set(false);
            // The window may be closed by now.
            let _ = window.update(cx, |_, window, _| (this.let_go)(window));
        })));
    }
}
