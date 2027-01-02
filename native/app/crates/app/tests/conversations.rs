#![allow(clippy::expect_used, clippy::panic, reason = "tests")]
//! Plays the recorded conversations of `tests/conversations` against the real helper, by the rules of its README and of
//! `tests/js/conversations.test.js`.
mod common;

use std::{
    collections::HashMap,
    fs, thread,
    time::{Duration, Instant},
};

use avanevis_core::backend::Backend as _;
use common::{Running, copy_recording, repository};
use futures::executor::block_on;
use serde_json::Value;

/// Puts what was kept in the place of its name.
fn fill(value: &Value, kept: &HashMap<String, Value>) -> Value {
    match value {
        Value::String(name) => kept.get(name).unwrap_or(value).clone(),
        Value::Array(items) => items.iter().map(|item| fill(item, kept)).collect(),
        Value::Object(fields) => (fields.iter())
            .map(|(name, field)| (name.clone(), fill(field, kept)))
            .collect(),
        _ => value.clone(),
    }
}

fn check(actual: Option<&Value>, expected: &Value, place: &str) -> Result<(), String> {
    let actual = actual.ok_or_else(|| format!("{place} is missing"))?;
    match expected {
        Value::String(any) if any == "*" => match actual {
            Value::Null => Err(format!("{place} is null")),
            _ => Ok(()),
        },
        Value::Array(items) => {
            let found = actual.as_array().ok_or_else(|| format!("{place} is no list"))?;
            if found.len() != items.len() {
                return Err(format!("{place} has {} items and not {}", found.len(), items.len()));
            }
            (items.iter().enumerate()).try_for_each(|(at, item)| check(found.get(at), item, &format!("{place}[{at}]")))
        }
        Value::Object(fields) => {
            let found = actual.as_object().ok_or_else(|| format!("{place} is no object"))?;
            let some = fields.get("has").and_then(Value::as_object);
            if some.is_none() && !(found.len() == fields.len() && found.keys().all(|name| fields.contains_key(name))) {
                return Err(format!("{place} has other fields: {:?}", found.keys()));
            }
            (some.unwrap_or(fields).iter())
                .try_for_each(|(name, field)| check(found.get(name), field, &format!("{place}.{name}")))
        }
        _ if actual == expected => Ok(()),
        _ => Err(format!("{place} is {actual} and not {expected}")),
    }
}

fn play(file: &str) {
    let text = fs::read(repository().join("tests/conversations").join(file)).expect("the conversation");
    let conversation: Value = serde_json::from_slice(&text).expect("JSON");
    let mut running = Running::new(|profile| {
        for name in conversation["recordings"].as_array().into_iter().flatten() {
            copy_recording(name.as_str().expect("a name"), profile);
        }
    });
    running.wait_for_start();
    let mut kept = HashMap::new();
    for (index, step) in conversation["steps"].as_array().expect("steps").iter().enumerate() {
        let channel = step["call"].as_str().expect("a channel");
        let place = format!("{file}, step {}, {channel}", index + 1);
        let args = step.get("args").map(|args| fill(args, &kept));
        let args = args.as_ref().and_then(Value::as_array).cloned().unwrap_or_default();
        let ask = || block_on(running.helper.call(channel, args.clone()));
        let answer = match step.get("until") {
            None => ask(),
            Some(wanted) => {
                let end = Instant::now() + Duration::from_secs(20);
                loop {
                    let answer = ask();
                    let fits = check(answer.as_ref().ok().and_then(Option::as_ref), wanted, &place);
                    match fits {
                        Ok(()) => break answer,
                        Err(problem) if Instant::now() > end => panic!("{problem}"),
                        Err(_) => thread::sleep(Duration::from_millis(50)),
                    }
                }
            }
        };
        let value = match (answer, step.get("error")) {
            (Err(fault), Some(error)) => {
                assert_eq!(Some(fault.message.as_str()), error.as_str(), "{place}");
                continue;
            }
            (Ok(value), None) => value,
            (answer, _) => panic!("{place}: {answer:?}"),
        };
        if step.get("missing").is_some() {
            assert_eq!(value, None, "{place} gave something");
        }
        if let Some(expected) = step.get("value") {
            check(value.as_ref(), &fill(expected, &kept), &place).unwrap_or_else(|problem| panic!("{problem}"));
        }
        for (name, way) in step.get("keep").and_then(Value::as_object).into_iter().flatten() {
            let way = way
                .as_array()
                .expect("a way")
                .iter()
                .map(|part| part.as_str().expect("a text"));
            let found = way.fold(value.as_ref(), |value, part| match value? {
                Value::Array(items) => items.get(part.parse::<usize>().ok()?),
                other => other.get(part),
            });
            kept.insert(name.clone(), found.expect("what is kept").clone());
        }
    }
}

#[test]
fn chat_and_settings() {
    play("chat-and-settings.json");
}

#[test]
fn library() {
    play("library.json");
}

/// A conversation that is added has to be played here too.
#[test]
fn none_is_left_out() {
    let mut files: Vec<_> = (fs::read_dir(repository().join("tests/conversations")).expect("the folder"))
        .filter_map(|entry| entry.expect("a file").file_name().into_string().ok())
        .filter(|name| name.ends_with(".json"))
        .collect();
    files.sort();
    assert_eq!(files, ["chat-and-settings.json", "library.json"]);
}
