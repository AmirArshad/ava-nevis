//! What the window knows of the side that owns recordings, library and models. Today that is the helper; later it is Rust
//! code, channel by channel, behind the same trait.
use futures::future::BoxFuture;
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Ok(None) is "nothing was given back", which is not the same as `null`.
pub type Answer = BoxFuture<'static, Result<Option<Value>, Fault>>;

/// None of these waits: they are called on the thread of the window.
pub trait Backend {
    /// A request by the name of its channel. JSON knows no `NaN`: it is `null` already in a `Value`, so check before.
    fn call(&self, channel: &str, args: Vec<Value>) -> Answer;
    /// What has happened to the window.
    fn tell(&self, event: WindowEvent);
    /// The answer to [`Heard::Ask`].
    fn answer(&self, question: u64, answer: Result<Value, Fault>);
    /// Starts it anew after [`Heard::Gone`]. It is heard in the same place as before.
    fn start_again(&self);
    /// Ends it by force, for one that answers nothing any more. [`Heard::Gone`] follows. A recorder that it has started
    /// saves by itself, or leaves its audio for the recovery.
    fn end(&self);
}

/// Why a request was refused. The text is for people, the code for programs.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
pub struct Fault {
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
}

impl Fault {
    pub fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            code: None,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(
    tag = "window",
    content = "details",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum WindowEvent {
    /// It is open and can be told things.
    Ready {},
    /// The close button. The window stays until it is told otherwise.
    Close {},
    Quit {},
    /// The person chose the app again, for example in the Dock.
    Reopen {},
    State {
        is_focused: bool,
        is_visible: bool,
        is_minimized: bool,
    },
    /// What became of a notification: `click`, `close` or `failed`.
    Notification {
        id: u64,
        event: &'static str,
    },
}

#[derive(Clone, Debug, PartialEq)]
pub enum Heard {
    Event {
        channel: String,
        payload: Option<Value>,
    },
    Tell(Tell),
    /// Needs exactly one [`Backend::answer`].
    Ask {
        id: u64,
        question: Question,
    },
    /// The last thing that is heard, until it is started again.
    Gone {
        /// None when the system ended it, or when it never ran.
        code: Option<i32>,
        /// Why it could not be started.
        problem: Option<String>,
    },
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(tag = "tell", content = "details", rename_all = "kebab-case")]
pub enum Tell {
    /// From here on requests are taken.
    Started {},
    /// It has heard `Close` or `Quit`. What it does about it can take long, this does not.
    Alive {},
    /// Another app has the library.
    AlreadyOpen {},
    /// It does not start with what it was given.
    Refused {
        message: String,
    },
    /// It has saved everything and ends.
    Ended {},
    Window {
        #[serde(rename = "do")]
        order: WindowOrder,
    },
    Notify {
        id: u64,
    },
    NotifyClose {},
    Message {
        title: String,
        #[serde(default)]
        text: String,
    },
    KeepAwake {},
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum WindowOrder {
    Show,
    Hide,
    Minimize,
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(tag = "what", content = "details", rename_all = "kebab-case")]
pub enum Question {
    MessageBox(MessageBox),
    OpenDialog(OpenDialog),
    SaveDialog(SaveDialog),
    OpenUrl { url: String },
    OpenPath { path: String },
    GpuInfo {},
}

/// The fields that Electron gives its message boxes, as far as a window of ours can show them.
#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageBox {
    #[serde(default, rename = "type")]
    pub kind: String,
    pub message: String,
    #[serde(default)]
    pub detail: String,
    pub buttons: Vec<String>,
    /// The button that Escape stands for.
    pub cancel_id: Option<usize>,
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
pub struct OpenDialog {
    /// Electron's words, such as `openFile` or `multiSelections`.
    #[serde(default)]
    pub properties: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveDialog {
    /// A name, or a whole path.
    #[serde(default)]
    pub default_path: String,
}
