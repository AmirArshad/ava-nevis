//! What the other side tells the window and asks of it, and what the window tells it about itself. The only place that
//! knows both. Screens ask it through [`Host::backend`] and hear its events by subscribing to the host.
use std::{collections::HashMap, path::Path, rc::Rc, time::Duration};

use avanevis_core::backend::{Backend, Fault, Heard, MessageBox, Question, Tell, WindowEvent, WindowOrder};
use futures::{Stream, StreamExt as _};
use gpui_kit::{
    AnyWindowHandle, App, AppContext as _, Context, Entity, EventEmitter, KeyBinding, Menu, MenuItem,
    PathPromptOptions, PromptButton, PromptLevel, SharedString, Subscription, Task, Window, actions,
};
use serde_json::{Value, json};

actions!(avanevis, [Quit]);

/// How long the other side may take to say that it has heard Close or Quit. Only one that hangs takes that long.
pub const SILENCE: Duration = Duration::from_secs(10);

/// An event by the name of its channel.
pub struct Event {
    pub channel: String,
    pub payload: Option<Value>,
}

pub struct Host {
    backend: Rc<dyn Backend>,
    window: AnyWindowHandle,
    /// Why there is nobody to ask, in words for the person.
    problem: Option<SharedString>,
    open: HashMap<u64, Open>,
    /// The last state, for a helper that is started later.
    told: Option<WindowEvent>,
    /// From a Close or Quit until anything is heard.
    silence: Option<Task<()>>,
    /// From "Start again" until the new helper says how it went.
    starting: Option<Task<()>>,
    /// The person has ended a helper that hung, in order to leave.
    is_leaving: bool,
    _watching: [Subscription; 3],
    _hearing: Task<()>,
}

/// A question that the person has not answered yet.
struct Open {
    /// The answer when the window goes away. As in `src/helper/desktop.js`: nobody is left to ask.
    without_window: Value,
    _asking: Task<()>,
}

impl EventEmitter<Event> for Host {}

impl Host {
    /// Listens from now on, and says that the window is ready.
    pub fn new(
        backend: Rc<dyn Backend>,
        heard: impl Stream<Item = Heard> + Unpin + 'static,
        window: &mut Window,
        cx: &mut App,
    ) -> Entity<Self> {
        let host = cx.new(|cx: &mut Context<Self>| {
            let handle = window.window_handle();
            Self {
                backend,
                window: handle,
                problem: None,
                open: HashMap::new(),
                told: None,
                silence: None,
                starting: None,
                is_leaving: false,
                _watching: [
                    cx.observe_window_activation(window, |this, window, _| this.tell_state(window)),
                    cx.observe_window_visibility(window, |this, _, window, _| this.tell_state(window)),
                    cx.on_window_closed({
                        let this = cx.weak_entity();
                        move |cx, closed| {
                            if closed == handle.window_id() {
                                let _ = this.update(cx, |this, _| this.answer_without_window());
                            }
                        }
                    }),
                ],
                _hearing: cx.spawn(async move |this, cx| {
                    let mut heard = heard;
                    while let Some(what) = heard.next().await {
                        let goes_on = this.update(cx, |this, cx| {
                            // Its process ends next. That is no news for a person who is leaving.
                            let is_last = what == Heard::Tell(Tell::Ended {}) && this.problem.is_none();
                            this.hear(what, cx);
                            !is_last
                        });
                        if !goes_on.unwrap_or(false) {
                            break;
                        }
                    }
                }),
            }
        });
        let this = host.downgrade();
        window.on_window_should_close(cx, move |_, cx| {
            this.update(cx, |this, cx| this.leaves_with(WindowEvent::Close {}, cx))
                .unwrap_or(true)
        });
        let this = host.downgrade();
        cx.on_action(move |_: &Quit, cx| {
            if this
                .update(cx, |this, cx| this.leaves_with(WindowEvent::Quit {}, cx))
                .unwrap_or(true)
            {
                cx.quit();
            }
        });
        host.update(cx, |this, _| {
            this.backend.tell(WindowEvent::Ready {});
            this.tell_state(window);
        });
        host
    }

    pub fn backend(&self) -> &dyn Backend {
        &*self.backend
    }

    /// Why nothing can be asked at the moment. Observe the host to see it change.
    pub fn problem(&self) -> Option<&SharedString> {
        self.problem.as_ref()
    }

    pub fn start_again(&mut self, cx: &mut Context<Self>) {
        if self.problem.take().is_some() {
            self.backend.start_again();
            self.starting = Some(cx.spawn(async move |this, cx| {
                cx.background_executor().timer(crate::START_LIMIT).await;
                let _ = this.update(cx, |this, cx| {
                    this.backend.end();
                    this.stop(NO_ANSWER, cx);
                });
            }));
            cx.notify();
        }
    }

    /// Whether the window may go at once. The other side decides, because it may have a recording to save. Without it
    /// there is nothing to wait for.
    fn leaves_with(&mut self, event: WindowEvent, cx: &mut Context<Self>) -> bool {
        if self.problem.is_some() {
            return true;
        }
        self.backend.tell(event);
        // One that is waited for already has had its time from the first press on.
        if self.silence.is_none() {
            self.silence = Some(cx.spawn(async move |this, cx| {
                cx.background_executor().timer(SILENCE).await;
                let Ok(ends) = this.update(cx, |this, cx| this.ask_to_end(cx)) else {
                    return;
                };
                let ends = ends.await == Ok(1);
                let _ = this.update(cx, |this, _| {
                    if ends {
                        this.is_leaving = true;
                        this.backend.end();
                    }
                    this.silence = None;
                });
            }));
        }
        false
    }

    fn ask_to_end(&self, cx: &mut Context<Self>) -> Task<Result<usize, ()>> {
        let question = MessageBox {
            kind: "warning".into(),
            message: "AvaNevis isn’t answering".into(),
            detail:
                "You can wait, or close it now. If you were recording, AvaNevis looks for the audio that was saved \
                     so far when you open it again."
                    .into(),
            buttons: vec!["Wait".into(), "Close now".into()],
            cancel_id: Some(0),
        };
        self.prompt(&question, cx)
    }

    fn tell_state(&mut self, window: &Window) {
        let state = WindowEvent::State {
            is_focused: window.is_window_active(),
            is_visible: window.is_visible(),
            // GPUI does not say it. A minimized window is not visible, and every use in `src/main` asks for both.
            is_minimized: false,
        };
        if self.told.as_ref() == Some(&state) {
            return;
        }
        self.backend.tell(state.clone());
        self.told = Some(state);
    }

    fn hear(&mut self, what: Heard, cx: &mut Context<Self>) {
        // Also while the question about it is open: that one then ends nothing.
        self.silence = None;
        if matches!(
            what,
            Heard::Gone { .. } | Heard::Tell(Tell::Started {} | Tell::AlreadyOpen {} | Tell::Refused { .. })
        ) {
            self.starting = None;
        }
        match what {
            Heard::Event { channel, payload } => cx.emit(Event { channel, payload }),
            Heard::Tell(tell) => self.obey(tell, cx),
            Heard::Ask { id, question } => self.ask(id, question, cx),
            Heard::Gone { code, problem } => {
                // A dialog that is still there must not answer a question of the next helper with the same number.
                self.open.clear();
                if self.is_leaving {
                    return cx.quit();
                }
                self.stop(gone_text(code, problem), cx);
            }
        }
    }

    /// The first reason stays: a helper that says why it does not start also ends.
    fn stop(&mut self, problem: impl Into<SharedString>, cx: &mut Context<Self>) {
        if self.problem.is_none() {
            self.problem = Some(problem.into());
            cx.notify();
        }
    }

    fn obey(&mut self, tell: Tell, cx: &mut Context<Self>) {
        match tell {
            // Only after `start_again`: the first one came before the window.
            Tell::Started {} => {
                self.backend.tell(WindowEvent::Ready {});
                if let Some(state) = self.told.clone() {
                    self.backend.tell(state);
                }
            }
            Tell::Alive {} => {}
            Tell::AlreadyOpen {} => self.stop("AvaNevis is already open. Quit the one that’s open first.", cx),
            Tell::Refused { message } => self.stop(message, cx),
            // One that was started again and found the library taken. The person still has to read that.
            Tell::Ended {} if self.problem.is_some() => {}
            Tell::Ended {} => cx.quit(),
            Tell::Window { order } => self.order(order, cx),
            Tell::Message { title, text } => {
                let message = MessageBox {
                    kind: "error".into(),
                    message: title,
                    detail: text,
                    buttons: vec!["OK".into()],
                    cancel_id: None,
                };
                self.prompt(&message, cx).detach();
            }
            // Notifications come in phase 4. Until then their work goes on as if the system had refused them.
            Tell::Notify { id } => self.backend.tell(WindowEvent::Notification { id, event: "failed" }),
            Tell::NotifyClose {} => {}
            // shortcut: a computer with Windows may fall asleep during a recording, until the system parts of phase 4.
            Tell::KeepAwake {} => {}
        }
    }

    fn order(&self, order: WindowOrder, cx: &mut Context<Self>) {
        // GPUI hides only the whole app, and only on the Mac. There is no tray yet that could show a window again.
        let hides_app = cfg!(target_os = "macos") && order == WindowOrder::Hide;
        if hides_app {
            cx.hide();
            return;
        }
        if order == WindowOrder::Show {
            cx.activate(true);
        }
        let _ = self.window.update(cx, |_, window, _| match order {
            WindowOrder::Show => window.activate_window(),
            WindowOrder::Hide | WindowOrder::Minimize => window.minimize_window(),
        });
    }

    fn ask(&mut self, id: u64, question: Question, cx: &mut Context<Self>) {
        match question {
            Question::MessageBox(message) => {
                let clicked = self.prompt(&message, cx);
                let dismissed = message.cancel_id.unwrap_or(0);
                let answer =
                    cx.background_spawn(async move { Ok(json!({ "response": clicked.await.unwrap_or(dismissed) })) });
                self.answer_later(id, json!({ "response": 1 }), answer, cx);
            }
            Question::OpenDialog(dialog) => {
                let has = |word| dialog.properties.iter().any(|property| property == word);
                // shortcut: GPUI cannot limit the types of files. Who asked checks the type and says so.
                let chosen = cx.prompt_for_paths(PathPromptOptions {
                    files: !has("openDirectory"),
                    directories: has("openDirectory"),
                    multiple: has("multiSelections"),
                    prompt: None,
                });
                let answer = cx.background_spawn(async move {
                    let paths = chosen.await.ok().transpose().map_err(dialog_fault)?.flatten();
                    let paths = paths.unwrap_or_default();
                    let paths = paths
                        .iter()
                        .map(|path| path_text(path))
                        .collect::<Result<Vec<_>, _>>()?;
                    Ok(json!({ "canceled": paths.is_empty(), "filePaths": paths }))
                });
                self.answer_later(id, json!({ "canceled": true, "filePaths": [] }), answer, cx);
            }
            Question::SaveDialog(dialog) => {
                let path = Path::new(&dialog.default_path);
                // Without a folder the system begins where the last file was saved.
                let folder = path.parent().unwrap_or(Path::new(""));
                let name = path.file_name().and_then(|name| name.to_str());
                let chosen = cx.prompt_for_new_path(folder, name);
                let answer = cx.background_spawn(async move {
                    Ok(match chosen.await.ok().transpose().map_err(dialog_fault)?.flatten() {
                        Some(path) => json!({ "canceled": false, "filePath": path_text(&path)? }),
                        None => json!({ "canceled": true }),
                    })
                });
                self.answer_later(id, json!({ "canceled": true }), answer, cx);
            }
            // The system does not tell GPUI whether it has a program for it.
            Question::OpenUrl { url } => {
                let answer = if may_open(&url) {
                    cx.open_url(&url);
                    Ok(Value::Null)
                } else {
                    Err(Fault::new("The window does not open this address."))
                };
                self.backend.answer(id, answer);
            }
            Question::OpenPath { path } => {
                cx.open_with_system(Path::new(&path));
                self.backend.answer(id, Ok(json!("")));
            }
            Question::GpuInfo {} => {
                let answer = Err(Fault::new("The window does not know the graphics card."));
                self.backend.answer(id, answer);
            }
        }
    }

    /// The number of the button. An error when it was closed without one.
    fn prompt(&self, message: &MessageBox, cx: &mut Context<Self>) -> Task<Result<usize, ()>> {
        // A question on a hidden window would wait for ever.
        self.order(WindowOrder::Show, cx);
        let level = match message.kind.as_str() {
            "error" => PromptLevel::Critical,
            "warning" => PromptLevel::Warning,
            _ => PromptLevel::Info,
        };
        let buttons: Vec<PromptButton> = (message.buttons.iter().enumerate())
            .map(|(index, label)| match message.cancel_id {
                Some(cancel) if cancel == index => PromptButton::cancel(label.clone()),
                _ => PromptButton::new(label.clone()),
            })
            .collect();
        let detail = (!message.detail.is_empty()).then_some(message.detail.as_str());
        let clicked = self.window.update(cx, |_, window, cx| {
            window.prompt(level, &message.message, detail, &buttons, cx)
        });
        cx.background_spawn(async move { clicked.map_err(drop)?.await.map_err(drop) })
    }

    fn answer_later(
        &mut self,
        id: u64,
        without_window: Value,
        answer: Task<Result<Value, Fault>>,
        cx: &mut Context<Self>,
    ) {
        let asking = cx.spawn(async move |this, cx| {
            let answer = answer.await;
            let _ = this.update(cx, |this, _| {
                if this.open.remove(&id).is_some() {
                    this.backend.answer(id, answer);
                }
            });
        });
        let open = Open {
            without_window,
            _asking: asking,
        };
        self.open.insert(id, open);
    }

    fn answer_without_window(&mut self) {
        for (id, open) in self.open.drain() {
            self.backend.answer(id, Ok(open.without_window));
        }
    }
}

/// The ways to end the app that are no button: a shortcut, and on the Mac its menu.
pub(crate) fn bind_quit(cx: &mut App) {
    let key = if cx.platform_info().is_mac() { "cmd-q" } else { "ctrl-q" };
    cx.bind_keys([KeyBinding::new(key, Quit, None)]);
    cx.set_menus([Menu::new("AvaNevis").items([MenuItem::action("Quit AvaNevis", Quit)])]);
}

/// Only what `resolveExternalUrl` of the app lets through: pages, a mail, and the settings of the Mac.
fn may_open(url: &str) -> bool {
    ["https://", "mailto:", "x-apple.systempreferences:"]
        .iter()
        .any(|start| url.starts_with(start))
}

fn path_text(path: &Path) -> Result<&str, Fault> {
    path.to_str()
        .ok_or_else(|| Fault::new("The name of this file cannot be read."))
}

fn dialog_fault(error: impl std::fmt::Display) -> Fault {
    Fault::new(format!("The dialog could not be shown: {error}"))
}

pub(crate) const NO_ANSWER: &str =
    "A part of AvaNevis does not answer. Try again. If that does not help, restart the computer.";

pub(crate) fn gone_text(code: Option<i32>, problem: Option<String>) -> String {
    match (problem, code) {
        (Some(problem), _) => format!("A part of AvaNevis could not be started. ({problem})"),
        (None, Some(code)) => format!("A part of AvaNevis has stopped. (Code {code})"),
        (None, None) => "A part of AvaNevis has stopped.".into(),
    }
}
