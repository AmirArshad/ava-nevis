#![allow(clippy::expect_used, clippy::panic, reason = "tests")]
//! The line to the helper from the side of the window: what goes well, and what happens when it does not.
mod common;

use std::time::Duration;

use avanevis::helper::{BUSY, GONE, Helper};
use avanevis_core::{
    backend::{Backend as _, Fault, Heard, MessageBox, Question, Tell, WindowEvent, WindowOrder},
    line::MAX_LINE_BYTES,
};
use common::{Running, made_up, program, wait_for};
use futures::{FutureExt as _, StreamExt as _, executor::block_on, future, stream::FuturesUnordered};
use serde_json::{Value, json};

fn gone(result: &Result<Option<Value>, Fault>) -> bool {
    matches!(result, Err(fault) if fault.code.as_deref() == Some(GONE))
}

fn is_gone(what: &Heard) -> bool {
    matches!(what, Heard::Gone { .. })
}

#[test]
fn answers_side_by_side_and_refuses_what_nobody_knows() {
    let mut running = Running::new(|_| {});
    running.wait_for_start();
    let channels = ["scan-recordings", "get-appearance", "toString"];
    let mut asked: FuturesUnordered<_> = channels
        .into_iter()
        .map(|channel| {
            running
                .helper
                .call(channel, vec![])
                .map(move |answer| (channel, answer))
        })
        .collect();
    let mut order = Vec::new();
    while let Some((channel, answer)) = block_on(asked.next()) {
        match channel {
            "get-appearance" => assert_eq!(answer, Ok(Some(json!("system")))),
            "toString" => assert_eq!(answer, Err(Fault::new("No handler for \"toString\"."))),
            _ => assert!(answer.is_ok(), "{answer:?}"),
        }
        order.push(channel);
    }
    assert_eq!(
        order.last(),
        Some(&"scan-recordings"),
        "a quick request waited for a slow one"
    );
}

#[test]
fn a_second_one_on_the_same_library_says_so_and_ends() {
    let mut first = Running::new(|_| {});
    first.wait_for_start();
    let (_second, mut heard) = Helper::start(program(first.profile()));
    let word = wait_for(&mut heard, |what| !matches!(what, Heard::Event { .. }));
    assert_eq!(word, Heard::Tell(Tell::AlreadyOpen {}));
    let end = Heard::Gone {
        code: Some(0),
        problem: None,
    };
    assert_eq!(wait_for(&mut heard, is_gone), end);
    let answer = block_on(first.helper.call("get-appearance", vec![]));
    assert_eq!(answer, Ok(Some(json!("system"))), "the first one goes on");
}

#[test]
fn a_start_that_is_not_complete_is_refused_with_the_reason() {
    let mut incomplete = program(std::path::Path::new("/nowhere"));
    incomplete.start.user_data = String::new();
    let (_helper, mut heard) = Helper::start(incomplete);
    let message = "\"userData\" is missing.".into();
    assert_eq!(block_on(heard.next()), Some(Heard::Tell(Tell::Refused { message })));
    let end = Heard::Gone {
        code: Some(1),
        problem: None,
    };
    assert_eq!(block_on(heard.next()), Some(end));
}

#[test]
fn the_close_button_asks_and_the_answers_are_obeyed() {
    let mut running = Running::new(|_| {});
    running.wait_for_start();
    let mut answer = |response: usize| {
        running.helper.tell(WindowEvent::Close {});
        let question = wait_for(&mut running.heard, |what| matches!(what, Heard::Ask { .. }));
        let Heard::Ask {
            id,
            question: Question::MessageBox(MessageBox { buttons, cancel_id, .. }),
        } = question
        else {
            panic!("{question:?}");
        };
        assert_eq!((buttons.len(), cancel_id), (3, Some(2)));
        running.helper.answer(id, Ok(json!({ "response": response })));
    };
    answer(2);
    answer(0);
    let order = wait_for(&mut running.heard, |what| {
        matches!(what, Heard::Tell(Tell::Window { .. }))
    });
    assert_ne!(
        order,
        Heard::Tell(Tell::Window {
            order: WindowOrder::Show
        })
    );
    let mut running = running;
    running.helper.tell(WindowEvent::Quit {});
    wait_for(&mut running.heard, |what| matches!(what, Heard::Tell(Tell::Ended {})));
    let end = Heard::Gone {
        code: Some(0),
        problem: None,
    };
    assert_eq!(block_on(running.heard.next()), Some(end));
}

#[test]
fn a_helper_that_dies_in_the_middle_of_requests_leaves_none_waiting_and_can_be_started_again() {
    let (helper, mut heard) = Helper::start(made_up(
        "lines((m) => {
           if (m.start) send({ tell: 'started', details: {} });
           if (m.call === 'die') process.kill(process.pid, 'SIGKILL');
           if (m.call === 'id') send({ id: m.id, value: m.id });
         });",
    ));
    let mut prev_id = 0u64;
    for _ in 0..2 {
        assert_eq!(block_on(heard.next()), Some(Heard::Tell(Tell::Started {})));
        let first = block_on(helper.call("id", vec![]))
            .expect("first id")
            .and_then(|v| v.as_u64())
            .expect("numeric id");
        assert!(first > prev_id, "request IDs stay strictly monotonic across restarts");
        helper.start_again();
        assert_eq!(
            block_on(helper.call("id", vec![])),
            Ok(Some(json!(first + 1))),
            "a running one is left alone"
        );
        prev_id = first + 1;
        let asked = future::join(helper.call("slow", vec![]), helper.call("die", vec![]));
        let (slow, die) = block_on(asked);
        assert!(gone(&slow) && gone(&die), "{slow:?} {die:?}");
        let end = block_on(heard.next());
        #[cfg(unix)]
        assert_eq!(
            end,
            Some(Heard::Gone {
                code: None,
                problem: None
            })
        );
        #[cfg(windows)]
        assert!(matches!(end, Some(Heard::Gone { .. })));
        let late = helper.call("id", vec![]).now_or_never().expect("no waiting for nobody");
        assert!(gone(&late));
        helper.start_again();
    }
}

#[test]
fn one_that_hangs_can_be_ended() {
    let (helper, mut heard) = Helper::start(made_up(
        "lines((m) => { if (m.start) send({ tell: 'started', details: {} }); else for (;;); });",
    ));
    assert_eq!(block_on(heard.next()), Some(Heard::Tell(Tell::Started {})));
    let asked = helper.call("x", vec![]);
    helper.end();
    assert!(gone(&block_on(asked)));
    assert!(matches!(block_on(heard.next()), Some(Heard::Gone { .. })));
    helper.end();
}

#[test]
fn close_and_quit_are_heard_at_once() {
    let mut running = Running::new(|_| {});
    running.wait_for_start();
    for event in [WindowEvent::Close {}, WindowEvent::Quit {}] {
        running.helper.tell(event);
        wait_for(&mut running.heard, |what| matches!(what, Heard::Tell(Tell::Alive {})));
    }
}

#[test]
fn a_program_that_does_not_exist_is_said_with_its_name() {
    let mut missing = made_up("");
    missing.command = "no-such-program-of-avanevis".into();
    let (_helper, mut heard) = Helper::start(missing);
    match block_on(heard.next()) {
        Some(Heard::Gone {
            code: None,
            problem: Some(problem),
        }) => {
            assert!(problem.starts_with("no-such-program-of-avanevis: "), "{problem}");
        }
        other => panic!("{other:?}"),
    }
}

/// The helper of each case would stay if its input were not closed.
#[test]
fn what_is_no_message_ends_the_line_and_the_helper() {
    let long = format!(
        "const part = 'x'.repeat(1 << 20); for (let i = 0; i < {}; i += 1) process.stdout.write(part);",
        MAX_LINE_BYTES / (1 << 20) + 1
    );
    for bad in ["console.log('no JSON');", "console.log('[1]');", &long] {
        let (helper, mut heard) = Helper::start(made_up(&format!(
            "process.stdout.on('error', () => {{}});
             lines((m) => {{ if (m.call) {{ {bad} send({{ id: m.id }}); }} }});"
        )));
        let answer = block_on(helper.call("x", vec![]));
        assert!(gone(&answer), "{bad:.40}: {answer:?}");
        assert!(
            matches!(block_on(heard.next()), Some(Heard::Gone { code: Some(0), .. })),
            "{bad:.40}"
        );
    }
}

#[test]
fn the_longest_line_is_still_read_and_a_longer_request_is_refused_here() {
    // The answer around the text takes 19 bytes.
    let (helper, _heard) = Helper::start(made_up(&format!(
        "lines((m) => {{ if (m.call) send({{ id: m.id, value: 'x'.repeat({} - 19) }}); }});",
        MAX_LINE_BYTES
    )));
    let text = block_on(helper.call("x", vec![])).expect("an answer").expect("a value");
    assert_eq!(text.as_str().map(str::len), Some(MAX_LINE_BYTES - 19));
    let refused = block_on(helper.call("x", vec![json!("x".repeat(MAX_LINE_BYTES))]));
    assert_eq!(refused, Err(Fault::new("The request is too large to be sent.")));
}

#[test]
fn an_unknown_question_is_answered_and_the_rest_goes_on() {
    let (helper, mut heard) = Helper::start(made_up(
        "lines((m) => {
           if (m.start) { send({ dance: 1 }); send({ ask: 9, what: 'colour', details: {} }); }
           if (m.answer) send({ event: 'answered', payload: m });
         });",
    ));
    let payload = json!({ "answer": 9, "error": { "message": "The window does not know this question." } });
    let event = Heard::Event {
        channel: "answered".into(),
        payload: Some(payload),
    };
    assert_eq!(block_on(heard.next()), Some(event));
    drop(helper);
    assert!(
        matches!(block_on(heard.next()), Some(Heard::Gone { code: Some(0), .. })),
        "a dropped one ends by itself"
    );
}

#[test]
fn asking_does_not_wait_for_the_process() {
    let before = std::time::Instant::now();
    let (helper, _heard) = Helper::start(made_up(
        "setTimeout(() => lines((m) => m.call && send({ id: m.id })), 1000);",
    ));
    let answer = helper.call("x", vec![]);
    helper.tell(WindowEvent::Ready {});
    assert!(before.elapsed() < Duration::from_millis(500), "{:?}", before.elapsed());
    assert_eq!(block_on(answer), Ok(None));
}

#[test]
fn a_helper_with_a_broken_line_that_reads_nothing_can_be_ended() {
    // Helper pauses stdin (never reads it, so the OS pipe fills and blocks the writer thread),
    // then emits corrupt stdout and refuses to exit on its own.
    let (helper, mut heard) = Helper::start(made_up(
        "process.stdin.pause();
         send({ tell: 'started', details: {} });
         setTimeout(() => { console.log('not json'); }, 150);
         setInterval(() => {}, 10_000);",
    ));
    assert_eq!(block_on(heard.next()), Some(Heard::Tell(Tell::Started {})));
    // Fill the OS stdin pipe buffer so the writer thread blocks in `write_all` holding `ChildStdin`.
    let big = json!("x".repeat(128 * 1024));
    let mut pending = Vec::new();
    for _ in 0..80 {
        pending.push(helper.call("flood", vec![big.clone()]));
    }
    let results: Vec<_> = pending.into_iter().map(block_on).collect();
    helper.end();
    let end = wait_for(&mut heard, is_gone);
    assert!(is_gone(&end), "{end:?}");
    for result in results {
        assert!(
            matches!(&result, Err(fault) if matches!(fault.code.as_deref(), Some(GONE | BUSY))),
            "{result:?}"
        );
    }
}

#[test]
fn ending_immediately_after_start_does_not_miss_the_spawned_child() {
    let (helper, mut heard) = Helper::start(made_up(
        "process.stdin.pause();
         setInterval(() => {}, 10_000);",
    ));
    // Call `end()` immediately, racing with `spawn()` on the background thread.
    helper.end();
    let started = std::time::Instant::now();
    let end = wait_for(&mut heard, is_gone);
    assert!(is_gone(&end), "{end:?}");
    assert!(
        started.elapsed() < Duration::from_secs(10),
        "early end() missed child: {:?}",
        started.elapsed()
    );
}

#[test]
fn bounded_outbound_channel_returns_busy_without_blocking_when_helper_stalls() {
    let (helper, mut heard) = Helper::start(made_up(
        "process.stdin.pause();
         send({ tell: 'started', details: {} });
         setInterval(() => {}, 10_000);",
    ));
    assert_eq!(block_on(heard.next()), Some(Heard::Tell(Tell::Started {})));
    let big = json!("x".repeat(128 * 1024));
    let before = std::time::Instant::now();
    let mut saw_busy = false;
    for _ in 0..200 {
        let answer = helper.call("flood", vec![big.clone()]);
        if let Some(Err(fault)) = answer.now_or_never()
            && fault.code.as_deref() == Some(BUSY)
        {
            saw_busy = true;
            break;
        }
    }
    assert!(saw_busy, "expected bounded outbound channel to return {BUSY}");
    assert!(before.elapsed() < Duration::from_secs(2), "{:?}", before.elapsed());
    helper.end();
    wait_for(&mut heard, is_gone);
}

#[test]
fn control_messages_and_latest_state_still_deliver_after_requests_hit_busy() {
    let folder = tempfile::tempdir().expect("a folder");
    let go_on = folder.path().join("go-on");
    let (helper, mut heard) = Helper::start(made_up(&format!(
        "process.stdin.pause();
         send({{ tell: 'started', details: {{}} }});
         const waiting = setInterval(() => {{
           if (!require('node:fs').existsSync({})) return;
           clearInterval(waiting);
           process.stdin.resume();
           lines((m) => {{
             if (m.window === 'close') send({{ event: 'got-close' }});
             if (m.answer === 42) send({{ event: 'got-answer', payload: m.value }});
             if (m.window === 'state') send({{ event: 'got-state', payload: m.details }});
           }});
         }}, 20);",
        json!(go_on)
    )));
    assert_eq!(block_on(heard.next()), Some(Heard::Tell(Tell::Started {})));
    let big = json!("x".repeat(128 * 1024));
    let mut saw_busy = false;
    for _ in 0..200 {
        let answer = helper.call("flood", vec![big.clone()]);
        if let Some(Err(fault)) = answer.now_or_never()
            && fault.code.as_deref() == Some(BUSY)
        {
            saw_busy = true;
            break;
        }
    }
    assert!(saw_busy, "request lane must be saturated");

    // Control messages and latest window state must not be dropped while the request lane is full.
    helper.tell(WindowEvent::Close {});
    helper.answer(42, Ok(json!({ "ok": true })));
    helper.tell(WindowEvent::State {
        is_focused: false,
        is_visible: true,
        is_minimized: false,
    });
    helper.tell(WindowEvent::State {
        is_focused: true,
        is_visible: true,
        is_minimized: false,
    });

    std::fs::write(&go_on, "").expect("the helper reads on");
    let (mut got_close, mut got_answer, mut last_state) = (false, false, None);
    while !(got_close && got_answer && last_state.is_some()) {
        match block_on(heard.next()) {
            Some(Heard::Event { channel, payload }) => match channel.as_str() {
                "got-close" => got_close = true,
                "got-answer" => {
                    assert_eq!(payload, Some(json!({ "ok": true })));
                    got_answer = true;
                }
                "got-state" => last_state = payload,
                _ => {}
            },
            other => panic!("unexpected event while waiting for control delivery: {other:?}"),
        }
    }
    assert_eq!(
        last_state,
        Some(json!({ "isFocused": true, "isVisible": true, "isMinimized": false }))
    );
    helper.end();
    wait_for(&mut heard, is_gone);
}

#[test]
fn restarting_while_previous_session_is_still_exiting_does_not_clobber_new_session() {
    // Emit corrupt stdout so the old session closes its line and enters `wait_for_end`,
    // while keeping the old process alive briefly before exiting on its own.
    let (helper, mut heard) = Helper::start(made_up(
        "lines((m) => {
           if (m.start) send({ tell: 'started', details: {} });
           if (m.call === 'break-slow') {
             console.log('not json');
             setTimeout(() => process.exit(0), 400);
           }
           if (m.call === 'ping') send({ id: m.id, value: m.id });
         });",
    ));
    assert_eq!(block_on(heard.next()), Some(Heard::Tell(Tell::Started {})));
    let first_id = block_on(helper.call("ping", vec![]))
        .expect("first ping")
        .and_then(|v| v.as_u64())
        .expect("id");
    // Trigger broken stdout; `call` returns GONE as soon as `session.close()` runs (before `wait_for_end` finishes).
    assert!(gone(&block_on(helper.call("break-slow", vec![]))));
    // Immediately restart while the old session's `wait_for_end` is still running.
    helper.start_again();
    wait_for(&mut heard, |what| what == &Heard::Tell(Tell::Started {}));
    // Wait past the old process exit to prove its `wait_for_end` did not clear or kill the replacement session.
    std::thread::sleep(Duration::from_millis(500));
    let second_id = block_on(helper.call("ping", vec![]))
        .expect("replacement session must stay alive")
        .and_then(|v| v.as_u64())
        .expect("id");
    assert!(
        second_id > first_id,
        "IDs must stay monotonic: {second_id} vs {first_id}"
    );
    helper.end();
    wait_for(&mut heard, is_gone);
}

#[test]
fn a_helper_that_still_saves_after_a_broken_line_is_left_alone() {
    let (_helper, mut heard) = Helper::start(made_up(
        "console.log('not json');
         process.stdin.resume();
         process.stdin.on('end', () => setTimeout(() => process.exit(7), 3_000));",
    ));
    assert_eq!(
        wait_for(&mut heard, is_gone),
        Heard::Gone {
            code: Some(7),
            problem: None
        }
    );
}

#[test]
fn what_was_asked_before_the_window_went_still_arrives_and_in_order() {
    let folder = tempfile::tempdir().expect("a folder");
    let told = folder.path().join("told.txt");
    let (helper, mut heard) = Helper::start(made_up(&format!(
        "process.stdin.pause();
         send({{ tell: 'started', details: {{}} }});
         const said = [];
         setTimeout(() => lines((m) => {{ if (m.call || m.window) said.push(m.call ?? m.window); }}), 300);
         process.stdin.on('end', () => {{
           require('node:fs').writeFileSync({}, said.join(' '));
           process.exit(0);
         }});",
        json!(told)
    )));
    assert_eq!(block_on(heard.next()), Some(Heard::Tell(Tell::Started {})));
    // More than the pipe of the system holds, so that the rest waits on our side.
    let big = json!("x".repeat(1024 * 1024));
    let _first = helper.call("first", vec![big]);
    let _stop = helper.call("stop", vec![json!({ "tag": "work" })]);
    helper.tell(WindowEvent::Quit {});
    drop(helper);
    wait_for(&mut heard, is_gone);
    assert_eq!(
        std::fs::read_to_string(&told).expect("what was told"),
        "first stop quit"
    );
}
