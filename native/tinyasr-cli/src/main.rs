//! Speech to text with TinyASR, on the processor and without any network code.
//!
//!     tinyasr-cli <16 kHz mono s16le WAV> <model.tzf> <silero_vad.onnx> <language code>
//!
//! Prints one JSON object on standard output, also when it fails:
//!
//!     {"success":true,"language":"fa","duration":12.4,"words":[{"text":"...","start":0.12,"end":0.48}]}
//!     {"success":false,"code":"audio","error":"..."}
//!
//! A word has `"join":true` when it is written without a space before it. The library gives no certainty for
//! a word, so there is none here. The exit code says what was wrong: see `Failure`.
//!
//!     tinyasr-cli detect <16 kHz mono s16le WAV> <tinylid.bin> <silero_vad.onnx>
//!
//! Says which languages it hears, the likeliest first, with the detector's own codes ("other" is one of them):
//!
//!     {"success":true,"duration":12.4,"speech":8.05,"languages":[{"language":"fa","certainty":0.9812}]}
//!
//! `speech`: the seconds of speech it listened to, at most about two minutes. Without any, `languages` is empty. It
//! decides nothing: what certainty is enough, and for which languages, is for the caller to say.

mod detect;
mod text;
mod wav;

use std::ffi::OsString;
use std::fmt::Write as _;
use std::io::Write as _;
use std::path::Path;
use std::process::ExitCode;

use text::Word;
use tinyasr::{Models, Transcription};
use wav::{RATE, Wav};

/// Greedy search. The library's default of 4 lost whole sentences more often (measured for both apps).
const BEAM: usize = 1;
/// The makers of the library measured no gain above four threads.
const MOST_THREADS: usize = 4;
/// How much sound is read at once: 30 seconds.
const BLOCK: usize = 30 * RATE;

#[derive(Clone, Copy, Debug, PartialEq)]
enum Failure {
    Usage = 2,
    Audio = 3,
    Model = 4,
    Language = 5,
    Engine = 6,
}

impl Failure {
    fn code(self) -> &'static str {
        match self {
            Failure::Usage => "usage",
            Failure::Audio => "audio",
            Failure::Model => "model",
            Failure::Language => "language",
            Failure::Engine => "engine",
        }
    }
}

type Outcome<T> = Result<T, (Failure, String)>;

fn main() -> ExitCode {
    // An error inside the library is reported below, as any other.
    std::panic::set_hook(Box::new(|_| {}));
    let outcome = std::panic::catch_unwind(|| run(std::env::args_os().skip(1).collect()))
        .unwrap_or_else(|_| Err((Failure::Engine, "TinyASR stopped with an internal error".to_string())));
    let (json, code) = match outcome {
        Ok(json) => (json, ExitCode::SUCCESS),
        Err((failure, message)) => {
            let mut json = format!("{{\"success\":false,\"code\":\"{}\",\"error\":", failure.code());
            push_string(&mut json, &message);
            json.push('}');
            (json, ExitCode::from(failure as u8))
        }
    };
    // Nobody reads the answer any more: no success, and no panic as with `println!`.
    if writeln!(std::io::stdout(), "{json}").is_err() {
        ExitCode::FAILURE
    } else {
        code
    }
}

fn run(arguments: Vec<OsString>) -> Outcome<String> {
    if arguments.first().is_some_and(|first| first == "detect") {
        let [_, audio, detector, voice_activity] = arguments.as_slice() else {
            return Err((
                Failure::Usage,
                "usage: tinyasr-cli detect <wav> <tinylid.bin> <silero_vad.onnx>".to_string(),
            ));
        };
        return detect::run(Path::new(audio), Path::new(detector), Path::new(voice_activity));
    }
    let [audio, model, voice_activity, language] = arguments.as_slice() else {
        return Err((
            Failure::Usage,
            "usage: tinyasr-cli <wav> <model.tzf> <silero_vad.onnx> <language>".to_string(),
        ));
    };
    let mut wav = Wav::open(Path::new(audio)).map_err(|message| (Failure::Audio, message))?;
    let language = language
        .to_str()
        .ok_or((Failure::Language, "the language is not valid text".to_string()))?;
    let mut models =
        Models::load_file(model, voice_activity).map_err(|message| (Failure::Model, message.to_string()))?;
    // The library would also take "uz" for "uz-Latn". Here only a code that the model names, so that nothing is guessed.
    if !models.langs().contains(&language) {
        return Err((
            Failure::Language,
            format!(
                "this model has no language {language:?}, only: {}",
                models.langs().join(", ")
            ),
        ));
    }
    models.set_threads(threads());
    let words = transcribe(&models, &mut wav, language)?;
    Ok(success_json(language, wav.len as f64 / RATE as f64, &words))
}

/// Half of the logical processors are about the real, fast ones.
fn threads() -> usize {
    (std::thread::available_parallelism().map_or(1, |n| n.get()) / 2).clamp(1, MOST_THREADS)
}

/// One pass over the whole recording, which the library cuts at pauses itself. It drops the sound it has read, so a
/// long recording needs no more memory than a short one.
///
/// Not in windows, as the phone does it to go on after the app was closed. At the edge of a window whole phrases got
/// lost in languages without spaces, where one "word" of the library can be a sentence. Over public clips in 18
/// languages one pass had fewer wrong and fewer lost words.
fn transcribe(models: &Models, wav: &mut Wav, language: &str) -> Outcome<Vec<Word>> {
    let mut pass = Transcription::new(models, language, BEAM).map_err(|message| (Failure::Language, message))?;
    let mut heard = Vec::new();
    for start in (0..wav.len).step_by(BLOCK) {
        let samples = wav
            .read(start..wav.len.min(start + BLOCK))
            .map_err(|message| (Failure::Audio, message))?;
        // A second at a time, so that the library never holds much more than it needs.
        for second in samples.chunks(RATE) {
            pass.push(second);
            heard.extend(pass.by_ref().flatten());
        }
    }
    pass.finish();
    heard.extend(pass.flatten());
    let mut words = checked(heard, wav.len as f64 / RATE as f64)?;
    text::tidy(&mut words);
    Ok(words)
}

/// The words with times that are numbers, in order and inside the recording.
fn checked(heard: Vec<tinyasr::Word>, duration: f64) -> Outcome<Vec<Word>> {
    let mut words = Vec::new();
    let mut floor = 0.0f64;
    for word in heard {
        if !word.start.is_finite() || !word.end.is_finite() {
            return Err((Failure::Engine, "TinyASR returned an invalid time".to_string()));
        }
        // The library fills up the last 40 ms, so a word can end a little after the sound.
        let start = f64::from(word.start).max(floor).min(duration);
        let end = f64::from(word.end).max(start).min(duration);
        floor = start;
        // A line break is no word.
        let text = word.text.trim();
        if !text.is_empty() {
            words.push(Word {
                text: text.to_string(),
                start,
                end,
                joined: word.join,
            });
        }
    }
    Ok(words)
}

fn success_json(language: &str, duration: f64, words: &[Word]) -> String {
    let mut json = "{\"success\":true,\"language\":".to_string();
    push_string(&mut json, language);
    let _ = write!(json, ",\"duration\":{duration:.3},\"words\":[");
    for (index, word) in words.iter().enumerate() {
        json.push_str(if index == 0 { "{\"text\":" } else { ",{\"text\":" });
        push_string(&mut json, &word.text);
        let _ = write!(
            json,
            ",\"start\":{:.3},\"end\":{:.3}{}}}",
            word.start,
            word.end,
            if word.joined { ",\"join\":true" } else { "" }
        );
    }
    json.push_str("]}");
    json
}

fn push_string(json: &mut String, text: &str) {
    json.push('"');
    for c in text.chars() {
        match c {
            '"' | '\\' => json.extend(['\\', c]),
            c if c < ' ' => {
                let _ = write!(json, "\\u{:04x}", c as u32);
            }
            c => json.push(c),
        }
    }
    json.push('"');
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::wav::tests::{temporary, wav_bytes};

    fn failure(arguments: &[&Path]) -> (Failure, String) {
        run(arguments.iter().map(|a| a.as_os_str().to_owned()).collect()).expect_err("accepted")
    }

    #[test]
    fn json_is_escaped() {
        let words = [
            Word {
                text: "a\"\\\n".to_string(),
                start: 0.12,
                end: 1.0,
                joined: false,
            },
            Word {
                text: "می‌روم".to_string(),
                start: 1.0,
                end: 2.0,
                joined: true,
            },
        ];
        assert_eq!(
            success_json("fa", 2.0, &words),
            "{\"success\":true,\"language\":\"fa\",\"duration\":2.000,\"words\":[\
             {\"text\":\"a\\\"\\\\\\u000a\",\"start\":0.120,\"end\":1.000},\
             {\"text\":\"می‌روم\",\"start\":1.000,\"end\":2.000,\"join\":true}]}"
        );
        assert!(success_json("fa", 0.0, &[]).ends_with("\"words\":[]}"));
    }

    #[test]
    fn times_stay_in_order_and_inside_the_recording() {
        let word = |text: &str, start, end| tinyasr::Word {
            text: text.to_string(),
            start,
            end,
            join: false,
        };
        let words = checked(
            vec![
                word("a", 0.5, 1.0),
                word("\n", 1.0, 1.0),
                word(" b", 0.4, 0.2),
                word("c", 1.9, 2.04),
            ],
            2.0,
        )
        .unwrap();
        let times: Vec<_> = words
            .iter()
            .map(|w| (w.text.as_str(), (w.start * 100.0).round(), (w.end * 100.0).round()))
            .collect();
        assert_eq!(times, [("a", 50.0, 100.0), ("b", 100.0, 100.0), ("c", 190.0, 200.0)]);
        assert_eq!(
            checked(vec![word("a", f32::NAN, 1.0)], 2.0).unwrap_err().0,
            Failure::Engine
        );
    }

    #[test]
    fn each_failure_has_its_own_code() {
        let sound = temporary("codes.wav", &wav_bytes(&[0; 1600]));
        let text = temporary("codes.txt", b"no model and no sound");
        let missing = Path::new("/no/such/file");
        assert_eq!(failure(&[]).0, Failure::Usage);
        assert_eq!(failure(&[&sound, &text, &text]).0, Failure::Usage);
        assert_eq!(failure(&[missing, &text, &text, Path::new("fa")]).0, Failure::Audio);
        assert_eq!(failure(&[&text, &text, &text, Path::new("fa")]).0, Failure::Audio);
        assert_eq!(failure(&[&sound, missing, &text, Path::new("fa")]).0, Failure::Model);
        assert_eq!(failure(&[&sound, &text, &text, Path::new("fa")]).0, Failure::Model);
        let detect = Path::new("detect");
        assert_eq!(failure(&[detect]).0, Failure::Usage);
        assert_eq!(failure(&[detect, &sound, &text]).0, Failure::Usage);
        assert_eq!(failure(&[detect, missing, &text, &text]).0, Failure::Audio);
        assert_eq!(failure(&[detect, &sound, missing, &text]).0, Failure::Model);
        assert_eq!(failure(&[detect, &sound, &text, &text]).0, Failure::Model);
        std::fs::remove_file(sound).unwrap();
        std::fs::remove_file(text).unwrap();
    }
}
