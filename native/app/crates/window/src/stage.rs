//! A window without a screen for the tests of texts. The usual one of GPUI gives every letter one width and draws them all
//! from left to right, so nothing about Persian can be tested with it. This one sets the text as the system does.
use std::sync::Arc;

use gpui_kit::{
    AnyWindowHandle, App, AppContext as _, Context, Entity, HeadlessAppContext, IntoElement, MouseButton,
    MouseDownEvent, MouseUpEvent, Pixels, PlatformInput, Point, Render, Window, div, point,
    prelude::*,
    px, size,
    test::{TestEventExt as _, TestWindowExt as _},
};

use crate::theme::{Look, SPACE_4, Theme};

/// Set to a folder, it makes the tests draw pictures into it.
const PICTURES: &str = "AVANEVIS_PICTURES";

struct Page<V>(Entity<V>);

impl<V: Render> Render for Page<V> {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let colours = Theme::global(cx).colours;
        div()
            .size_full()
            .p(SPACE_4)
            .bg(colours.surface_0)
            .text_color(colours.text_primary)
            .child(self.0.clone())
    }
}

/// The view comes first, because it has to be let go before the app is.
pub struct Stage<V> {
    pub view: Entity<V>,
    pub window: AnyWindowHandle,
    pub cx: HeadlessAppContext,
}

impl<V: Render> Stage<V> {
    pub fn open(width: f32, height: f32, build: impl FnOnce(&mut Window, &mut Context<V>) -> V) -> Self {
        #[cfg(target_os = "macos")]
        let text = Arc::new(gpui_platform_apple::AppleTextSystem::new());
        // On Windows the platform without a screen sets no text at all.
        #[cfg(not(target_os = "macos"))]
        let text = gpui_kit::platform::current_platform(cfg!(not(windows))).text_system();
        let mut cx = HeadlessAppContext::with_platform(text, Arc::new(()), || {
            if std::env::var_os(PICTURES).is_some() {
                gpui_kit::platform::current_headless_renderer()
            } else {
                Ok(None)
            }
        });
        cx.allow_parking();
        cx.update(crate::prepare);
        let mut view = None;
        let window = cx
            .open_window(size(px(width), px(height)), |window, cx| {
                let made = cx.new(|cx| build(window, cx));
                view = Some(made.clone());
                cx.new(|_| Page(made))
            })
            .expect("a window without a screen");
        let mut stage = Self {
            window: window.into(),
            view: view.expect("the view"),
            cx,
        };
        stage.draw();
        stage
    }

    pub fn on<R>(&mut self, act: impl FnOnce(&mut Window, &mut App) -> R) -> R {
        let done = self.cx.update_window(self.window, |_, window, cx| act(window, cx));
        self.cx.run_until_parked();
        done.expect("the window is open")
    }

    pub fn act<R>(&mut self, act: impl FnOnce(&mut V, &mut Window, &mut Context<V>) -> R) -> R {
        let view = self.view.clone();
        self.on(|window, cx| view.update(cx, |view, cx| act(view, window, cx)))
    }

    pub fn read<R>(&mut self, read: impl FnOnce(&V, &App) -> R) -> R {
        let view = self.view.clone();
        self.cx.update(|cx| read(view.read(cx), cx))
    }

    pub fn draw(&mut self) {
        self.on(|window, cx| window.render_frame(cx));
    }

    pub fn press(&mut self, keys: &str) {
        for key in keys.split(' ') {
            self.on(|window, cx| window.press(key, cx));
        }
    }

    pub fn write(&mut self, text: &str) {
        self.on(|window, cx| window.input(text, cx));
    }

    fn mouse(&mut self, event: PlatformInput) {
        self.on(|window, cx| {
            window.dispatch_event(event, cx);
            window.render_frame(cx);
        });
    }

    pub fn click(&mut self, at: Point<Pixels>, count: usize, shift: bool) {
        let modifiers = gpui_kit::Modifiers {
            shift,
            ..Default::default()
        };
        self.mouse(PlatformInput::MouseDown(MouseDownEvent {
            button: MouseButton::Left,
            position: at,
            modifiers,
            click_count: count,
            first_mouse: false,
        }));
        self.mouse(PlatformInput::MouseUp(MouseUpEvent {
            button: MouseButton::Left,
            position: at,
            modifiers,
            click_count: count,
        }));
    }

    /// Presses at the first place and moves over the others, without letting go.
    pub fn hold(&mut self, places: &[Point<Pixels>]) {
        self.on(|window, cx| {
            window.pointer_down(places[0], MouseButton::Left, cx);
            for place in &places[1..] {
                window.pointer_move(*place, Some(MouseButton::Left), cx);
            }
        });
    }

    pub fn let_go(&mut self, at: Point<Pixels>) {
        self.on(|window, cx| window.pointer_up(at, MouseButton::Left, cx));
    }

    pub fn copied(&mut self) -> Option<String> {
        self.cx
            .update(|cx| cx.read_from_clipboard().and_then(|item| item.text()))
    }

    /// Draws the window as it is, dark and light, when pictures are wanted.
    pub fn picture(&mut self, name: &str) {
        let Some(folder) = std::env::var_os(PICTURES) else {
            return;
        };
        self.cx.simulate_window_scale_factor_change(self.window, 2.);
        for (light, look) in [(false, "dark"), (true, "light")] {
            self.cx.update(|cx| {
                Theme::show(
                    Look {
                        light,
                        more_contrast: false,
                    },
                    cx,
                )
            });
            self.draw();
            let image = self.cx.capture_screenshot(self.window).expect("a picture");
            let path = std::path::Path::new(&folder).join(format!("{name}--{look}.png"));
            image.save(path).expect("the folder for pictures is there");
        }
    }
}

/// A little to the right of and below a corner, so that it is not on the edge of a letter.
pub fn inside(corner: Point<Pixels>, x: f32) -> Point<Pixels> {
    corner + point(px(x), px(6.))
}
