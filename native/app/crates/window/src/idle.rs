//! Lets go of memory while the window shows a picture that does not change.
use std::{cell::Cell, rc::Rc, time::Duration};

use gpui_kit::{App, IntoElement, Task, Window, canvas, prelude::*};

/// After fast input GPUI goes on presenting for one second without painting, so this has to be longer.
pub const QUIET: Duration = Duration::from_secs(3);

/// Runs `let_go` once after every spell of drawing. The root view puts [`Idle::watch`] into each of its frames.
#[derive(Clone)]
pub struct Idle {
    let_go: Rc<dyn Fn(&Window)>,
    /// Counts the frames, so that the waiting task sees whether there was a new one.
    frames: Rc<Cell<usize>>,
    waiting: Rc<Cell<Option<Task<()>>>>,
    is_waiting: Rc<Cell<bool>>,
}

impl Idle {
    pub fn new(let_go: impl Fn(&Window) + 'static) -> Self {
        Self {
            let_go: Rc::new(let_go),
            frames: Rc::default(),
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
        self.frames.set(self.frames.get().wrapping_add(1));
        if self.is_waiting.replace(true) {
            return;
        }
        let (this, window) = (self.clone(), window.window_handle());
        self.waiting.set(Some(cx.spawn(async move |cx| {
            loop {
                let before = this.frames.get();
                cx.background_executor().timer(QUIET).await;
                if this.frames.get() == before {
                    break;
                }
            }
            this.is_waiting.set(false);
            // The window may be closed by now.
            let _ = window.update(cx, |_, window, _| (this.let_go)(window));
        })));
    }
}
