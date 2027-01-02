//! What a clock and two sound bars cost while a recording runs: drawn by GPUI, or by the Mac's own layers in a small
//! view that GPUI holds. `METERS` is `none`, `gpui` or `native`, `RATE` the pictures a second.
use std::{cell::Cell, ffi::{CString, c_void}, ptr::NonNull, rc::Rc, time::{Duration, Instant}};

use gpui::{App, Bounds, Context, NativeView, Render, Window, WindowBounds, WindowOptions, div, prelude::*, px, rgb, size};
use objc2::{class, msg_send, runtime::AnyObject};
use objc2_core_foundation::{CGPoint, CGRect, CGSize};

#[link(name = "CoreGraphics", kind = "framework")]
unsafe extern "C" {
    fn CGColorCreateSRGB(r: f64, g: f64, b: f64, a: f64) -> *mut c_void;
}
#[link(name = "QuartzCore", kind = "framework")]
unsafe extern "C" {}

fn level(at: Duration, n: f64) -> f64 {
    0.5 + 0.45 * (at.as_secs_f64() * (7. + n * 3.)).sin()
}

struct Layers { bars: [*mut AnyObject; 2], text: *mut AnyObject, shown: Cell<u64> }

fn rect(x: f64, y: f64, w: f64, h: f64) -> CGRect {
    CGRect { origin: CGPoint { x, y }, size: CGSize { width: w, height: h } }
}

impl Layers {
    /// The view and what moves in it. SAFETY of all calls: AppKit objects on the main thread, kept for the whole run.
    fn new() -> (NonNull<c_void>, Self) {
        unsafe {
            let view: *mut AnyObject = msg_send![class!(NSView), alloc];
            let view: *mut AnyObject = msg_send![view, initWithFrame: rect(0., 0., 400., 80.)];
            let _: () = msg_send![view, setWantsLayer: true];
            let root: *mut AnyObject = msg_send![view, layer];
            let paint = |layer: *mut AnyObject, r, g, b| {
                // The type that the runtime expects is a CGColor, which msg_send checks only in debug builds.
                let _: () = objc2::msg_send![layer, setValue: CGColorCreateSRGB(r, g, b, 1.).cast::<AnyObject>(), forKey: string("backgroundColor")];
            };
            paint(root, 0.09, 0.10, 0.11);
            let bars = [20., 40.].map(|y| {
                let bar: *mut AnyObject = msg_send![class!(CALayer), new];
                let _: () = msg_send![bar, setAnchorPoint: CGPoint { x: 0., y: 0. }];
                let _: () = msg_send![bar, setFrame: rect(120., y, 10., 10.)];
                paint(bar, 0.40, 0.68, 0.54);
                let _: () = msg_send![root, addSublayer: bar];
                bar
            });
            let text: *mut AnyObject = msg_send![class!(CATextLayer), new];
            let _: () = msg_send![text, setFrame: rect(10., 24., 100., 30.)];
            let _: () = msg_send![text, setFontSize: 22.0_f64];
            let _: () = msg_send![text, setContentsScale: 2.0_f64];
            let _: () = msg_send![root, addSublayer: text];
            (NonNull::new(view.cast()).expect("a view"), Self { bars, text, shown: Cell::new(u64::MAX) })
        }
    }

    fn show(&self, at: Duration) {
        objc2::rc::autoreleasepool(|_| unsafe {
            let _: () = msg_send![class!(CATransaction), begin];
            // Without `GLIDE` the bars jump, and the Mac draws 20 pictures a second in place of 120.
            if std::env::var_os("GLIDE").is_some() {
                let _: () = msg_send![class!(CATransaction), setAnimationDuration: 0.05_f64];
            } else {
                let _: () = msg_send![class!(CATransaction), setDisableActions: true];
            }
            for (n, bar) in self.bars.iter().enumerate() {
                let _: () = msg_send![*bar, setBounds: rect(0., 0., 260. * level(at, n as f64), 10.)];
            }
            if self.shown.replace(at.as_secs()) != at.as_secs() {
                let _: () = msg_send![self.text, setString: string(&clock(at))];
            }
            let _: () = msg_send![class!(CATransaction), commit];
        });
    }
}

fn string(text: &str) -> *mut AnyObject {
    let text = CString::new(text).expect("no zero in it");
    unsafe { msg_send![class!(NSString), stringWithUTF8String: text.as_ptr()] }
}

fn clock(at: Duration) -> String { format!("{:02}:{:02}", at.as_secs() / 60, at.as_secs() % 60) }

struct Page { native: Option<NativeView>, idle: crate::spare::Idle, start: Instant, moves: bool }

impl Render for Page {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        let (idle, at) = (self.idle.clone(), self.start.elapsed());
        let bar = |n: f64| div().h(px(10.)).w(px(260. * level(at, n) as f32)).bg(rgb(0x65ad8a));
        div().size_full().bg(rgb(0x171a1d)).text_color(rgb(0xe7e9e6))
            .child(gpui::canvas(|_, _, _| (), move |_, (), window, cx| idle.drawn(window, cx)).absolute())
            .child(div().p_4().child("Recorder"))
            .when(self.moves, |d| d.child(div().flex().gap_4().child(clock(at)).child(div().flex().flex_col().gap_2().child(bar(0.)).child(bar(1.)))))
            .when_some(self.native.clone(), |d, view| d.child(div().w(px(400.)).h(px(80.)).child(view)))
    }
}

pub fn run() {
    let kind = std::env::var("METERS").unwrap_or_default();
    let every = Duration::from_secs_f64(1. / crate::number("RATE").unwrap_or(20.));
    gpui_platform::application().run(move |cx: &mut App| {
        let bounds = Bounds::centered(None, size(px(1200.), px(800.)), cx);
        let options = WindowOptions { window_bounds: Some(WindowBounds::Windowed(bounds)), ..Default::default() };
        let opening = cx.open_window(options, move |window, cx| {
            crate::spare::keep_copies(window, 2);
            let start = Instant::now();
            let layers = (kind == "native").then(|| {
                let (view, layers) = Layers::new();
                // SAFETY: a new NSView that is in no other window.
                (unsafe { NativeView::new(view, window, cx) }.expect("a view of the Mac"), Rc::new(layers))
            });
            let page = cx.new(|_| Page {
                native: layers.as_ref().map(|(view, _)| view.clone()),
                idle: crate::spare::Idle::new(Some(Duration::from_secs(3))), start, moves: kind == "gpui",
            });
            // Is giving back quick while nobody sees the window?
            if let Ok(how) = std::env::var("HIDE") {
                let handle = window.window_handle();
                cx.spawn(async move |cx| {
                    cx.background_executor().timer(Duration::from_millis(1500)).await;
                    let _ = handle.update(cx, |_, window, cx| if how == "hide" { cx.hide() } else { window.minimize_window() });
                }).detach();
            }
            let (this, moves) = (page.downgrade(), kind == "gpui");
            cx.spawn(async move |cx| loop {
                cx.background_executor().timer(every).await;
                if moves { let _ = this.update(cx, |_, cx| cx.notify()); }
                else if let Some((_, layers)) = &layers { layers.show(start.elapsed()); }
            }).detach();
            page
        });
        cx.spawn(async move |_| { opening.await.expect("a window"); }).detach();
        cx.activate(true);
    });
}
