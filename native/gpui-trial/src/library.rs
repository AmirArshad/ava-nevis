//! Reads the library the way the app writes it: `meetings.json` and one Markdown file for each transcript.
use std::{collections::HashMap, fs, ops::Range, path::Path, path::PathBuf};

use anyhow::{Context as _, Result};
use gpui::SharedString;
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Row {
    title: String,
    date: String,
    duration_seconds: f64,
    audio_path: PathBuf,
    transcript_path: PathBuf,
    tag: Option<String>,
}

pub struct Recording {
    pub title: SharedString,
    pub folded: String,
    pub day: SharedString,
    pub when: SharedString,
    pub length: SharedString,
    pub seconds: f64,
    pub audio: PathBuf,
    pub transcript: PathBuf,
    pub tag: usize,
}

pub const TAGS: [&str; 11] = [
    "meeting",
    "appointment",
    "call",
    "interview",
    "lecture",
    "podcast",
    "video",
    "voice-note",
    "brainstorm",
    "music",
    "other",
];
const MONTHS: [&str; 12] = [
    "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];

pub fn load(folder: &Path) -> Result<Vec<Recording>> {
    let path = folder.join("recordings/meetings.json");
    let rows: Vec<Row> =
        serde_json::from_slice(&fs::read(&path).with_context(|| path.display().to_string())?)?;
    Ok(rows.into_iter().map(recording).collect())
}

fn recording(row: Row) -> Recording {
    let part = |range: Range<usize>| row.date.get(range).unwrap_or("");
    let month = part(5..7)
        .parse::<usize>()
        .ok()
        .and_then(|m| MONTHS.get(m.wrapping_sub(1)))
        .unwrap_or(&"");
    let day = format!("{} {month}", part(8..10).trim_start_matches('0'));
    let seconds = row.duration_seconds;
    let length = match seconds as u64 {
        s if s >= 3600 => format!("{} h {:02}", s / 3600, s % 3600 / 60),
        s if s >= 60 => format!("{} min", s / 60),
        s => format!("{s} s"),
    };
    Recording {
        folded: row.title.to_lowercase(),
        when: format!(
            "{day} {}, {} · {}",
            part(0..4),
            part(11..16),
            clock(seconds)
        )
        .into(),
        title: row.title.into(),
        day: day.into(),
        length: length.into(),
        seconds,
        audio: row.audio_path,
        transcript: row.transcript_path,
        tag: row
            .tag
            .and_then(|tag| TAGS.iter().position(|known| *known == tag))
            .unwrap_or(10),
    }
}

pub fn clock(seconds: f64) -> String {
    let s = seconds.max(0.) as u64;
    if s >= 3600 {
        format!("{}:{:02}:{:02}", s / 3600, s % 3600 / 60, s % 60)
    } else {
        format!("{}:{:02}", s / 60, s % 60)
    }
}

/// One paragraph on the page: a part of a transcript with its head line, or a block of a summary.
#[derive(Default)]
pub struct Block {
    pub head: Option<Head>,
    pub text: SharedString,
    pub strong: Vec<Range<usize>>,
    pub heading: bool,
    pub bullet: bool,
    pub rtl: bool,
}

pub struct Head {
    pub time: SharedString,
    pub speaker: SharedString,
    pub tone: usize,
    pub start: f64,
}

/// The first letter with a direction decides, as `dir="auto"` does in the page.
pub fn is_rtl(text: &str) -> bool {
    text.chars()
        .find(|c| c.is_alphabetic())
        .is_some_and(|c| matches!(c as u32, 0x590..=0x8FF | 0xFB1D..=0xFDFF | 0xFE70..=0xFEFF))
}

fn seconds_of(clock: &str) -> f64 {
    clock.split(':').fold(0., |sum, part| {
        sum * 60. + part.parse::<f64>().unwrap_or(0.)
    })
}

pub fn parse_transcript(markdown: &str) -> Vec<Block> {
    let body = markdown
        .split_once("## Transcript")
        .map_or(markdown, |(_, body)| body);
    let mut tones = HashMap::new();
    let mut blocks: Vec<Block> = Vec::new();
    for line in body.lines().map(str::trim).filter(|line| !line.is_empty()) {
        let head = line
            .strip_prefix("**[")
            .and_then(|rest| rest.split_once("]**"))
            .and_then(|(time, tail)| {
                let (start, end) = time.split_once(" - ")?;
                let speaker = tail
                    .trim()
                    .trim_matches('*')
                    .trim_end_matches(':')
                    .to_string();
                let next = tones.len();
                let tone = *tones.entry(speaker.clone()).or_insert(next);
                Some(Head {
                    time: format!("{start} – {end}").into(),
                    speaker: format!("Speaker {}", tone + 1).into(),
                    tone: tone % 6,
                    start: seconds_of(start),
                })
            });
        match (head, blocks.last_mut()) {
            (Some(head), _) => blocks.push(Block {
                head: Some(head),
                ..Block::default()
            }),
            (None, Some(block)) => {
                block.text = if block.text.is_empty() {
                    line.to_string()
                } else {
                    format!("{} {line}", block.text)
                }
                .into();
                block.rtl = is_rtl(&block.text);
            }
            (None, None) => {}
        }
    }
    blocks
}

/// The few tags that the app allows in a summary: headings, lists, paragraphs, bold. All else stays plain text.
#[cfg_attr(feature = "kit", allow(dead_code))]
pub fn parse_summary(markdown: &str) -> Vec<Block> {
    markdown
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .map(|line| {
            let heading = line.starts_with('#');
            let bullet = line.starts_with("- ");
            let (mut text, mut strong) = (String::new(), Vec::new());
            for (number, part) in line
                .trim_start_matches('#')
                .trim_start_matches("- ")
                .trim()
                .split("**")
                .enumerate()
            {
                if number % 2 == 1 {
                    strong.push(text.len()..text.len() + part.len());
                }
                text.push_str(part);
            }
            Block {
                rtl: is_rtl(&text),
                text: text.into(),
                strong,
                heading,
                bullet,
                head: None,
            }
        })
        .collect()
}
