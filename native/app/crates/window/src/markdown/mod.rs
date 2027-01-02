//! The Markdown of a summary and of an answer in Chat.
mod direction;
mod read;
#[cfg(test)]
mod tests;
mod view;
mod words;

pub use view::{Markdown, MarkdownEvent};

use gpui_kit::SharedString;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Summary,
    /// An answer, in which the sources can be pressed.
    Chat,
}

/// A place in a recording that the app itself has found and checked. An answer names it by its `evidence_id`.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Citation {
    pub evidence_id: SharedString,
    pub recording_id: SharedString,
    pub title: SharedString,
    /// The second at which it starts.
    pub start: Option<f64>,
    /// Whether it comes from the summary of the recording.
    pub from_summary: bool,
}

impl Citation {
    /// The time as it is shown, such as 14:22 or 1:01:05.
    pub fn time(&self) -> Option<String> {
        let seconds = self.start.filter(|start| start.is_finite() && *start >= 0.)? as u64;
        let (hours, minutes, seconds) = (seconds / 3600, seconds / 60 % 60, seconds % 60);
        Some(if hours > 0 {
            format!("{hours}:{minutes:02}:{seconds:02}")
        } else {
            format!("{minutes:02}:{seconds:02}")
        })
    }

    fn is_same_place(&self, other: &Self) -> bool {
        (&self.recording_id, self.from_summary, self.time()) == (&other.recording_id, other.from_summary, other.time())
    }

    /// The name on its button, without the time.
    fn short_title(&self) -> String {
        let title = match self.title.trim() {
            "" => "Recording",
            title => title,
        };
        if title.chars().count() > 34 {
            let start: String = title.chars().take(33).collect();
            format!("{}…", start.trim_end())
        } else {
            title.to_owned()
        }
    }

    /// What a press on it does.
    fn action(&self) -> String {
        let title = match self.title.trim() {
            "" => "recording",
            title => title,
        };
        match self.time() {
            Some(time) => format!("Open {title} at {time}"),
            None if self.from_summary => format!("Open {title} summary"),
            None => format!("Open {title}"),
        }
    }
}
