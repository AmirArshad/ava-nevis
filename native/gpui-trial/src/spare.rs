//! Gives the spare copies of the window back while nothing is drawn.
//!
//! The Mac keeps every copy of the window that it once handed out, 15 MB each at 1200 × 800, although only the one on
//! the screen is needed when nothing moves. A layer forgets its spare copies when its size changes and a copy of the
//! new size is taken. So the size goes to 1 × 1 and back. The copy on the screen stays.
use std::{cell::Cell, rc::Rc, time::{Duration, Instant}};

use gpui::{App, Task, Window};
use objc2::{class, msg_send, rc::autoreleasepool, runtime::AnyObject};
use objc2_core_foundation::CGSize;
use raw_window_handle::{HasWindowHandle, RawWindowHandle};

unsafe extern "C" {
    fn malloc_zone_pressure_relief(zone: *mut std::ffi::c_void, goal: usize) -> usize;
}

fn layer(window: &Window) -> Option<*mut AnyObject> {
    let RawWindowHandle::AppKit(handle) = HasWindowHandle::window_handle(window).ok()?.as_raw() else { return None };
    // SAFETY: the view belongs to the open window and this is the main thread.
    let layer: *mut AnyObject = unsafe { msg_send![handle.ns_view.as_ptr().cast::<AnyObject>(), layer] };
    (!layer.is_null()).then_some(layer)
}

pub fn keep_copies(window: &Window, count: usize) {
    if let Some(layer) = layer(window) {
        // SAFETY: GPUI gives the view a CAMetalLayer, which takes 2 or 3.
        unsafe { let _: () = msg_send![layer, setMaximumDrawableCount: count]; }
    }
}

pub fn give_back(window: &Window) {
    let Some(layer) = layer(window) else { return };
    let none = CGSize { width: 1., height: 1. };
    // SAFETY: a CAMetalLayer on the main thread, where GPUI also draws; no copy is held between two frames.
    autoreleasepool(|_| unsafe {
        let _: () = msg_send![class!(CATransaction), begin];
        let _: () = msg_send![class!(CATransaction), setDisableActions: true];
        let size: CGSize = msg_send![layer, drawableSize];
        let _: () = msg_send![layer, setDrawableSize: none];
        // `size`: does the change of the size do it alone? Taking a copy can wait up to a second.
        if std::env::var("TRIAL_GIVE_HOW").as_deref() != Ok("size") {
            autoreleasepool(|_| { let _: *mut AnyObject = msg_send![layer, nextDrawable]; });
        }
        let _: () = msg_send![layer, setDrawableSize: size];
        let _: () = msg_send![class!(CATransaction), commit];
    });
}

#[derive(Clone)]
pub struct Idle {
    last: Rc<Cell<Instant>>,
    wait: Rc<Cell<Option<Task<()>>>>,
    armed: Rc<Cell<bool>>,
    pub after: Option<Duration>,
    pub frames: Rc<std::cell::RefCell<Vec<Instant>>>,
}

impl Idle {
    pub fn new(after: Option<Duration>) -> Self {
        Self { last: Rc::new(Cell::new(Instant::now())), wait: Rc::default(), armed: Rc::default(), after, frames: Rc::default() }
    }

    /// Call in every frame.
    pub fn drawn(&self, window: &Window, cx: &App) {
        let now = Instant::now();
        self.last.set(now);
        if let Ok(mut frames) = self.frames.try_borrow_mut() { frames.push(now); }
        let Some(after) = self.after else { return };
        if self.armed.replace(true) { return }
        let (this, handle) = (self.clone(), window.window_handle());
        self.wait.set(Some(cx.spawn(async move |cx| {
            loop {
                let rest = after.saturating_sub(this.last.get().elapsed());
                if rest.is_zero() { break }
                cx.background_executor().timer(rest).await;
            }
            this.armed.set(false);
            let _ = handle.update(cx, |_, window, _| {
                let start = Instant::now();
                give_back(window);
                if std::env::var_os("TRIAL_PRESSURE").is_some() {
                    // SAFETY: asks every heap to hand back its empty pages.
                    let freed = unsafe { malloc_zone_pressure_relief(std::ptr::null_mut(), 0) };
                    println!("the heap handed back {:.1} MB", freed as f64 / 1e6);
                }
                println!("gave back in {:.2} ms", start.elapsed().as_secs_f64() * 1000.);
            });
        })));
    }
}
