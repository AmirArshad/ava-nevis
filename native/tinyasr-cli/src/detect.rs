//! Which language is spoken in a recording: `tinyasr-cli detect`.
//!
//! The detector hears at most 30 seconds of speech at once. A long recording is read in blocks of 30 seconds, one
//! in memory at a time, and only the speech in them is kept. The blocks come in an order that is spread over the
//! recording from the start on, so a greeting in another language does not decide, and reading stops at two minutes
//! of speech. Where little is said it goes on until it has that much or has read every block, so speech anywhere in
//! a recording is found. The answers are joined by their mean, each weighted by its seconds of speech: when parts
//! differ, no language gets a high certainty.

use std::fmt::Write as _;
use std::path::Path;

use tinyasr::lid::{Mode, Model};

use crate::wav::{RATE, Wav};
use crate::{Failure, Outcome, push_string, threads};

/// What the detector hears at once.
const PIECE: usize = 30 * RATE;
/// Enough speech to stop at.
const ENOUGH: usize = 4 * PIECE;
/// How many languages the answer names.
const NAMED: usize = 5;

pub fn run(audio: &Path, detector: &Path, voice_activity: &Path) -> Outcome<String> {
    let mut wav = Wav::open(audio).map_err(|message| (Failure::Audio, message))?;
    let model_error = |message: &str| (Failure::Model, message.to_string());
    let mut model = Model::from_file(detector).map_err(model_error)?;
    let voice = std::fs::read(voice_activity).map_err(|_| model_error("vad file: cannot read"))?;
    model.set_vad(&voice).map_err(model_error)?;
    model.set_threads(threads());

    let (mut sum, mut heard, mut speech) = (vec![0.0f64; model.languages().len()], 0, Vec::new());
    let mut hear = |speech: &[f32], heard: &mut usize| {
        for (total, p) in sum.iter_mut().zip(model.predict_parallel(speech, Mode::Fast)) {
            *total += f64::from(p) * speech.len() as f64;
        }
        *heard += speech.len();
    };
    for block in spread(wav.len.div_ceil(PIECE)) {
        let start = block * PIECE;
        let samples = wav
            .read(start..wav.len.min(start + PIECE))
            .map_err(|message| (Failure::Audio, message))?;
        speech.extend(model.speech(&samples).unwrap_or_default());
        while speech.len() >= PIECE {
            hear(&speech[..PIECE], &mut heard);
            speech.drain(..PIECE);
        }
        if heard + speech.len() >= ENOUGH {
            break;
        }
    }
    if !speech.is_empty() {
        hear(&speech, &mut heard);
    }
    let mean: Vec<f32> = sum.iter().map(|total| (total / heard.max(1) as f64) as f32).collect();
    if mean.iter().any(|p| !p.is_finite()) {
        return Err((
            Failure::Engine,
            "the language detector returned an invalid number".to_string(),
        ));
    }
    let languages = if heard == 0 {
        Vec::new()
    } else {
        model.top(&mean, NAMED)
    };
    Ok(answer(wav.len, heard, &languages))
}

/// Every number below `count` once: first 0, then the middle, the quarters, the eighths and so on.
fn spread(count: usize) -> impl Iterator<Item = usize> {
    let size = count.next_power_of_two();
    let bits = size.trailing_zeros();
    (0..size)
        .map(move |i| {
            if bits == 0 {
                i
            } else {
                i.reverse_bits() >> (usize::BITS - bits)
            }
        })
        .filter(move |&i| i < count)
}

fn answer(samples: usize, speech: usize, languages: &[(&str, f32)]) -> String {
    let seconds = |count: usize| count as f64 / RATE as f64;
    let mut json = format!(
        "{{\"success\":true,\"duration\":{:.3},\"speech\":{:.3},\"languages\":[",
        seconds(samples),
        seconds(speech)
    );
    for (index, (language, certainty)) in languages.iter().enumerate() {
        json.push_str(if index == 0 {
            "{\"language\":"
        } else {
            ",{\"language\":"
        });
        push_string(&mut json, language);
        let _ = write!(json, ",\"certainty\":{certainty:.4}}}");
    }
    json.push_str("]}");
    json
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn blocks_are_spread_and_each_comes_once() {
        assert_eq!(spread(0).count(), 0);
        assert_eq!(spread(1).collect::<Vec<_>>(), [0]);
        assert_eq!(spread(8).collect::<Vec<_>>(), [0, 4, 2, 6, 1, 5, 3, 7]);
        for count in [2, 3, 5, 100, 361] {
            let mut blocks: Vec<usize> = spread(count).collect();
            // The first four reach over most of the recording.
            assert!(
                count < 5 || blocks[..4].iter().max() >= Some(&(count / 2)),
                "{blocks:?}"
            );
            blocks.sort_unstable();
            assert!(blocks.into_iter().eq(0..count));
        }
    }

    #[test]
    fn the_answer_names_languages_or_none() {
        assert_eq!(
            answer(12 * RATE, 8 * RATE + 800, &[("fa", 0.98125), ("ku-Sorani", 0.01)]),
            "{\"success\":true,\"duration\":12.000,\"speech\":8.050,\"languages\":[\
             {\"language\":\"fa\",\"certainty\":0.9812},{\"language\":\"ku-Sorani\",\"certainty\":0.0100}]}"
        );
        assert_eq!(
            answer(RATE, 0, &[]),
            "{\"success\":true,\"duration\":1.000,\"speech\":0.000,\"languages\":[]}"
        );
    }
}
