#![allow(clippy::expect_used, clippy::panic, reason = "tests")]
//! The whole way of a recording through the real helper and the real recorder with made-up devices, and what is left when
//! one side ends on the way. Whatever happens, the library has it once, with the language that was chosen.
mod common;

use std::{
    thread,
    time::{Duration, Instant},
};

use avanevis_core::backend::{Backend as _, Fault, Heard, Tell, WindowEvent};
use common::{Running, program, repository, wait_for};
use futures::executor::block_on;
use serde_json::{Value, json};

/// The microphone and the desktop audio that recorder_process.py makes up. Linux has names for them.
const DEVICES: (&str, &str) = if cfg!(target_os = "linux") {
    ("pulse-source:mic", "pulse-monitor:out.monitor")
} else {
    ("0", "1")
};

/// As `--at` of `with-made-up-sound.js`.
#[derive(Clone, Copy, Debug)]
enum End {
    Kill,
    LoseWindow,
}

fn sound(at: Option<(&str, End)>) -> Running {
    Running::with(|profile| {
        let mut program = program(profile);
        let sound = repository().join("tests/fixtures/helper/with-made-up-sound.js");
        program.args.splice(0..0, ["-r".into(), sound.into()]);
        if let Some((moment, end)) = at {
            let end = match end {
                End::Kill => "kill",
                End::LoseWindow => "lose-window",
            };
            let reached = profile.join("reached").display().to_string();
            program.args.push(format!("--at={moment}:{end}:{reached}").into());
        }
        program
    })
}

fn call(running: &Running, channel: &str, args: Value) -> Result<Value, Fault> {
    block_on(running.helper.call(channel, vec![args])).map(Option::unwrap_or_default)
}

/// Records for about a second and gives the number of the recording.
fn record(running: &mut Running, more: Value) -> u64 {
    let mut options = json!({
        "micId": DEVICES.0, "loopbackId": DEVICES.1, "captureMode": "mic-and-desktop", "isFirstRecording": true,
        "transcriptionSelection": { "engine": "parakeet", "language": "fr" },
    });
    for (name, value) in more.as_object().expect("an object") {
        options[name] = value.clone();
    }
    let started = call(running, "start-recording", options).expect("an answer");
    assert_eq!(started["success"], true, "{started}");
    let session = started["sessionId"].as_u64().expect("a number");
    for _ in 0..6 {
        wait_for(
            &mut running.heard,
            |what| matches!(what, Heard::Event { channel, .. } if channel == "audio-levels"),
        );
    }
    let tag = call(
        running,
        "set-recording-tag",
        json!({ "sessionId": session, "tag": "call" }),
    );
    assert_eq!(tag.expect("an answer")["success"], true);
    session
}

fn start_again(running: &mut Running) {
    running.helper.start_again();
    running.wait_for_start();
}

fn meetings(running: &Running) -> Vec<Value> {
    let found = call(running, "list-meetings", Value::Null).expect("the library");
    found.as_array().expect("a list").clone()
}

/// What the window does at each start, until the library has what is expected. A recorder that lost its helper may
/// still be saving.
fn look_until_found(running: &Running) -> Value {
    let end = Instant::now() + Duration::from_secs(40);
    loop {
        // It is refused while a recovery or an older save runs.
        let scanned = call(running, "scan-recordings", Value::Null);
        // Where the system ends the recorder with its helper, as Windows may, its capture waits for the recovery that the
        // window offers. Without a name it is for all that wait.
        let recovered = cfg!(windows).then(|| block_on(running.helper.call("recover-recording", vec![])));
        let found = meetings(running);
        if !found.is_empty() {
            let _ = call(running, "scan-recordings", Value::Null);
            return only(running);
        }
        assert!(Instant::now() < end, "it did not come: {scanned:?} {recovered:?}");
        thread::sleep(Duration::from_millis(100));
    }
}

/// The one recording of the library, whole.
fn only(running: &Running) -> Value {
    let found = meetings(running);
    assert_eq!(found.len(), 1, "{found:?}");
    let seconds = found[0]["durationSeconds"].as_f64().expect("a length");
    assert!((0.5..30.0).contains(&seconds), "{seconds}");
    let audio = found[0]["audioPath"].as_str().expect("a path");
    assert!(std::fs::metadata(audio).expect("the audio").len() > 1000);
    let captures = (std::fs::read_dir(running.profile().join("recordings")).expect("the folder"))
        .filter(|entry| {
            entry
                .as_ref()
                .is_ok_and(|entry| entry.file_name().to_string_lossy().ends_with(".capture"))
        })
        .count();
    assert_eq!(captures, 0, "a part of the recording stayed behind");
    found[0].clone()
}

#[test]
fn start_switch_mute_stop_and_save() {
    let mut running = sound(None);
    running.wait_for_start();
    let session = record(&mut running, json!({}));
    let language =
        json!({ "sessionId": session, "transcriptionSelection": { "engine": "parakeet", "language": "de" } });
    let changed = call(&running, "set-recording-transcription-selection", language).expect("an answer");
    assert_eq!(changed["transcriptionSelection"]["language"], "de", "{changed}");
    for muted in [true, false] {
        let mute = json!({ "sessionId": session, "source": "mic", "muted": muted });
        let answer = call(&running, "set-recording-source-mute", mute).expect("an answer");
        assert_eq!(answer["mutedSources"]["mic"], muted, "{answer}");
    }
    let stopped = call(&running, "stop-recording", json!({ "save": true })).expect("an answer");
    assert_eq!(stopped["saved"]["success"], true, "{stopped}");
    let saved = only(&running);
    assert_eq!(saved["id"], stopped["saved"]["meeting"]["id"]);
    assert_eq!((&saved["tag"], &saved["language"]), (&json!("call"), &json!("de")));
    assert_eq!(
        call(&running, "get-recording-state", Value::Null).expect("a state")["state"],
        "idle"
    );
}

#[test]
fn a_recording_without_a_transcript_stays_one() {
    let mut running = sound(Some(("recorder-ended", End::Kill)));
    running.wait_for_start();
    record(&mut running, json!({ "audioOnly": true }));
    let _ = call(&running, "stop-recording", json!({ "save": true }));
    wait_for(&mut running.heard, |what| matches!(what, Heard::Gone { .. }));
    start_again(&mut running);
    let found = look_until_found(&running);
    let error = found["transcriptionError"].as_str().expect("a reason");
    assert!(error.starts_with("AUDIO_ONLY_NOT_TRANSCRIBED"), "{error}");
    assert_eq!(found["transcriptionRequest"], Value::Null);
}

#[test]
fn a_discarded_recording_never_comes_back() {
    let mut running = sound(None);
    running.wait_for_start();
    let session = record(&mut running, json!({}));
    let discarded = call(&running, "cancel-recording", json!({ "sessionId": session })).expect("an answer");
    assert_eq!(discarded["cancelled"], true);
    running.helper.tell(WindowEvent::Quit {});
    wait_for(&mut running.heard, |what| matches!(what, Heard::Gone { .. }));
    start_again(&mut running);
    call(&running, "scan-recordings", Value::Null).expect("a look");
    assert_eq!(meetings(&running), Vec::<Value>::new());
}

/// One side ends at each handover of Stop.
fn stop_and_end(moment: &str, end: End) {
    let mut running = sound(Some((moment, end)));
    running.wait_for_start();
    record(&mut running, json!({}));
    let answer = running.helper.call("stop-recording", vec![json!({ "save": true })]);
    let mut said_goodbye = false;
    wait_for(&mut running.heard, |what| {
        matches!(what, Heard::Gone { .. } | Heard::Tell(Tell::Ended {}))
    });
    if let End::LoseWindow = end {
        said_goodbye = true;
        wait_for(&mut running.heard, |what| matches!(what, Heard::Gone { .. }));
    }
    drop(block_on(answer));
    start_again(&mut running);
    let found = look_until_found(&running);
    assert_eq!(
        found["transcriptionRequest"]["language"], "fr",
        "{moment} {end:?}: {found}"
    );
    // Known limit of `recording.md`: a helper that dies before the library has the recording takes the tag with it.
    let keeps_tag = said_goodbye || moment == "save-ended";
    assert_eq!(
        found["tag"],
        if keeps_tag { json!("call") } else { Value::Null },
        "{moment} {end:?}"
    );
}

#[test]
fn the_helper_dies_when_the_recorder_has_ended() {
    stop_and_end("recorder-ended", End::Kill);
}

#[test]
fn the_helper_dies_when_the_save_begins() {
    stop_and_end("save-begins", End::Kill);
}

#[test]
fn the_helper_dies_when_the_library_has_it() {
    stop_and_end("save-ended", End::Kill);
}

#[test]
fn the_window_dies_when_the_recorder_has_ended() {
    stop_and_end("recorder-ended", End::LoseWindow);
}

#[test]
fn the_window_dies_when_the_save_begins() {
    stop_and_end("save-begins", End::LoseWindow);
}

#[test]
fn the_window_dies_when_the_library_has_it() {
    stop_and_end("save-ended", End::LoseWindow);
}

/// Without a Stop, and right after one. `quits`: as from the menu, else the line just ends.
fn leave(stops: bool, quits: bool) {
    let mut running = sound(None);
    running.wait_for_start();
    record(&mut running, json!({}));
    let answer = stops.then(|| running.helper.call("stop-recording", vec![json!({ "save": true })]));
    if quits {
        running.helper.tell(WindowEvent::Quit {});
    } else {
        running.lose_window();
    }
    wait_for(&mut running.heard, |what| {
        matches!(what, Heard::Gone { code: Some(0), .. })
    });
    drop(answer);
    running.open_again();
    let found = only(&running);
    assert_eq!(
        (&found["tag"], &found["transcriptionRequest"]["language"]),
        (&json!("call"), &json!("fr"))
    );
}

#[test]
fn the_window_dies_while_it_records() {
    leave(false, false);
}

#[test]
fn the_window_dies_right_after_stop() {
    leave(true, false);
}

#[test]
fn quit_while_it_records() {
    leave(false, true);
}

#[test]
fn quit_right_after_stop() {
    leave(true, true);
}

/// The recorder outlives its helper, and saves by itself what it has.
fn kill_the_helper(stops: bool) {
    let mut running = sound(None);
    running.wait_for_start();
    record(&mut running, json!({}));
    if cfg!(windows) {
        // The recorder dies with it there, and then only the audio is safe that it wrote, once in a second.
        thread::sleep(Duration::from_secs(3));
    }
    let answer = stops.then(|| running.helper.call("stop-recording", vec![json!({ "save": true })]));
    running.helper.end();
    wait_for(&mut running.heard, |what| matches!(what, Heard::Gone { .. }));
    drop(answer);
    start_again(&mut running);
    let found = look_until_found(&running);
    assert_eq!(found["transcriptionRequest"]["language"], "fr", "{found}");
}

#[test]
fn the_helper_dies_while_it_records() {
    kill_the_helper(false);
}

#[test]
fn the_helper_dies_right_after_stop() {
    kill_the_helper(true);
}

/// During the countdown nothing was kept, so nothing may appear. A stop then answers the start.
#[test]
fn what_ends_in_the_countdown_leaves_nothing() {
    for end in ["window", "helper", "quit", "stop"] {
        let mut running = sound(None);
        running.wait_for_start();
        let options = json!({
            "micId": DEVICES.0, "loopbackId": DEVICES.1, "captureMode": "mic-and-desktop", "isFirstRecording": true, "countdownMs": 10_000,
        });
        let start = running.helper.call("start-recording", vec![options]);
        // Levels come before the opening too: the recorder is ready and holds.
        wait_for(
            &mut running.heard,
            |what| matches!(what, Heard::Event { channel, .. } if channel == "audio-levels"),
        );
        match end {
            "window" => running.lose_window(),
            "helper" => running.helper.end(),
            "quit" => running.helper.tell(WindowEvent::Quit {}),
            _ => {
                let stopped = call(&running, "stop-recording", json!({ "save": true })).expect("an answer");
                assert_eq!(
                    (&stopped["cancelled"], stopped.get("saved")),
                    (&json!(true), None),
                    "{stopped}"
                );
                let started = block_on(start).expect("an answer").expect("a value");
                assert_eq!(started["code"], "RECORDING_STOPPED");
                assert_eq!(meetings(&running), Vec::<Value>::new());
                continue;
            }
        }
        wait_for(&mut running.heard, |what| matches!(what, Heard::Gone { .. }));
        drop(block_on(start));
        running.open_again();
        // A recorder that lost its helper may need a moment to throw away what it holds.
        let recordings = running.profile().join("recordings");
        let left = || {
            (std::fs::read_dir(&recordings).into_iter().flatten().flatten())
                .filter(|entry| entry.file_name().to_string_lossy().contains(".capture"))
                .count()
        };
        let limit = Instant::now() + Duration::from_secs(20);
        while left() > 0 && Instant::now() < limit && !cfg!(windows) {
            thread::sleep(Duration::from_millis(50));
        }
        assert!(left() == 0 || cfg!(windows), "{end}");
        call(&running, "scan-recordings", Value::Null).expect("a look");
        assert_eq!(meetings(&running), Vec::<Value>::new(), "{end}");
    }
}
