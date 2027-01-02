#![allow(clippy::expect_used, clippy::panic, reason = "tests")]
//! What the other side tells and asks, on the window of the app with a made-up back end.
use std::{
    cell::{Cell, RefCell},
    path::PathBuf,
    rc::Rc,
};

use avanevis_core::backend::{
    Answer, Backend, Fault, Heard, MessageBox, OpenDialog, Question, SaveDialog, Tell, WindowEvent,
};
use avanevis_window::{FirstWord, MainWindow, SILENCE, START_LIMIT, first_word, first_word_in_time, main_window};
use futures::{
    FutureExt as _,
    channel::mpsc::{UnboundedSender, unbounded},
    executor::block_on,
    stream,
};
use gpui_kit::{
    AnyWindowHandle, App, AppContext as _, Entity, TestAppContext, VisualTestContext, Window, WindowOptions,
    WindowVisibility, test::TestWindowExt as _,
};
use serde_json::{Value, json};

#[derive(Clone, Debug, PartialEq)]
enum Said {
    Told(WindowEvent),
    Answered(u64, Result<Value, Fault>),
    StartedAgain,
    Ended,
}

#[derive(Clone, Default)]
struct MadeUp(Rc<RefCell<Vec<Said>>>);

impl Backend for MadeUp {
    fn call(&self, _: &str, _: Vec<Value>) -> Answer {
        futures::future::ready(Ok(None)).boxed()
    }

    fn tell(&self, event: WindowEvent) {
        self.0.borrow_mut().push(Said::Told(event));
    }

    fn answer(&self, question: u64, answer: Result<Value, Fault>) {
        self.0.borrow_mut().push(Said::Answered(question, answer));
    }

    fn start_again(&self) {
        self.0.borrow_mut().push(Said::StartedAgain);
    }

    fn end(&self) {
        self.0.borrow_mut().push(Said::Ended);
    }
}

struct Opened {
    window: AnyWindowHandle,
    view: Entity<MainWindow>,
    backend: MadeUp,
    other_side: UnboundedSender<Heard>,
}

impl Opened {
    /// Says it, lets everything happen, and gives what the window said since the last time.
    fn say(&self, what: Heard, cx: &mut TestAppContext) -> Vec<Said> {
        self.other_side.unbounded_send(what).expect("the window listens");
        self.said(cx)
    }

    fn said(&self, cx: &mut TestAppContext) -> Vec<Said> {
        cx.run_until_parked();
        self.backend.0.take()
    }

    fn act(&self, cx: &mut TestAppContext, act: impl FnOnce(&mut Window, &mut App)) -> Vec<Said> {
        cx.update_window(self.window, |_, window, cx| {
            window.render_frame(cx);
            act(window, cx);
        })
        .expect("the window is open");
        self.said(cx)
    }

    /// The close button. True when the window would go.
    fn close(&self, cx: &TestAppContext) -> bool {
        VisualTestContext::from_window(self.window, cx).simulate_close()
    }

    fn problem(&self, cx: &mut TestAppContext) -> Option<String> {
        let mut problem = None;
        self.act(cx, |window, _| {
            problem = window
                .try_find("problem")
                .and_then(|found| found.label().map(String::from));
        });
        problem
    }
}

async fn open(cx: &mut TestAppContext) -> Opened {
    cx.update(avanevis_window::prepare);
    let backend = MadeUp::default();
    let (other_side, heard) = unbounded();
    let given = Rc::new(backend.clone());
    let (window, view) = cx
        .update(|cx| {
            gpui_kit::open_window(WindowOptions::default(), cx, |window, cx| {
                main_window(given, heard, window, cx)
            })
        })
        .await
        .expect("a window without a screen");
    Opened {
        window,
        view,
        backend,
        other_side,
    }
}

fn question(id: u64, message: &str) -> Heard {
    Heard::Ask {
        id,
        question: Question::MessageBox(MessageBox {
            kind: "question".into(),
            message: message.into(),
            detail: "More about it.".into(),
            buttons: ["Keep", "Stop and Quit", "Cancel"].map(String::from).into(),
            cancel_id: Some(2),
        }),
    }
}

fn ask(id: u64, question: Question) -> Heard {
    Heard::Ask { id, question }
}

fn answered(id: u64, value: Value) -> Vec<Said> {
    vec![Said::Answered(id, Ok(value))]
}

const GONE: Heard = Heard::Gone {
    code: Some(3),
    problem: None,
};

#[gpui_kit::test]
async fn says_that_it_is_ready_and_how_it_is(cx: &mut TestAppContext) {
    let opened = open(cx).await;
    let said = opened.said(cx);
    assert_eq!(said.first(), Some(&Said::Told(WindowEvent::Ready {})));
    assert!(
        matches!(said.get(1), Some(Said::Told(WindowEvent::State { .. }))),
        "{said:?}"
    );
    let seen = |visibility, cx: &mut TestAppContext| {
        cx.simulate_window_visibility_change(opened.window, visibility);
        opened.said(cx)
    };
    let hidden = seen(WindowVisibility::Hidden, cx);
    assert!(
        matches!(hidden[..], [Said::Told(WindowEvent::State { is_visible: false, .. })]),
        "{hidden:?}"
    );
    assert_eq!(
        seen(WindowVisibility::Hidden, cx),
        [],
        "unchanged state is not sent twice"
    );
}

#[gpui_kit::test]
async fn the_close_button_and_quit_leave_the_decision_to_the_other_side(cx: &mut TestAppContext) {
    let opened = open(cx).await;
    opened.said(cx);
    assert!(!opened.close(cx), "the window stays");
    assert_eq!(opened.said(cx), [Said::Told(WindowEvent::Close {})]);
    let key = if cfg!(target_os = "macos") { "cmd-q" } else { "ctrl-q" };
    let said = opened.act(cx, |window, cx| window.press(key, cx));
    assert_eq!(said, [Said::Told(WindowEvent::Quit {})]);
}

#[gpui_kit::test]
async fn a_question_is_answered_with_the_button_that_was_pressed(cx: &mut TestAppContext) {
    let opened = open(cx).await;
    opened.said(cx);
    for (id, button, response) in [(1, "Keep", 0), (2, "Stop and Quit", 1), (3, "Cancel", 2)] {
        let said = opened.say(question(id, "Still recording."), cx);
        assert!(!said.iter().any(|said| matches!(said, Said::Answered(..))), "{said:?}");
        let shown = cx.pending_prompt();
        assert_eq!(shown, Some(("Still recording.".into(), "More about it.".into())));
        cx.simulate_prompt_answer(button);
        assert_eq!(opened.said(cx), answered(id, json!({ "response": response })));
    }
}

#[gpui_kit::test]
async fn an_open_question_is_answered_once_when_the_window_goes(cx: &mut TestAppContext) {
    let opened = open(cx).await;
    opened.say(question(4, "Still recording."), cx);
    let said = opened.act(cx, |window, _| window.remove_window());
    assert_eq!(said, answered(4, json!({ "response": 1 })));
    cx.simulate_prompt_answer("Keep");
    assert_eq!(opened.said(cx), []);
}

#[gpui_kit::test]
async fn files_are_chosen_or_not(cx: &mut TestAppContext) {
    let opened = open(cx).await;
    opened.said(cx);
    let open_dialog = |id| {
        let properties = vec!["openFile".into()];
        ask(id, Question::OpenDialog(OpenDialog { properties }))
    };
    opened.say(open_dialog(1), cx);
    cx.simulate_path_prompt_response(|options| {
        assert!(options.files && !options.directories && !options.multiple);
        Some(vec![PathBuf::from("/a/中.mp3")])
    });
    let chosen = json!({ "canceled": false, "filePaths": ["/a/中.mp3"] });
    assert_eq!(opened.said(cx), answered(1, chosen));
    opened.say(open_dialog(2), cx);
    cx.simulate_path_prompt_response(|_| None);
    assert_eq!(
        opened.said(cx),
        answered(2, json!({ "canceled": true, "filePaths": [] }))
    );

    let save_dialog = |id| {
        let default_path = "/b/notes.md".into();
        ask(id, Question::SaveDialog(SaveDialog { default_path }))
    };
    opened.say(save_dialog(3), cx);
    cx.simulate_new_path_selection(|folder| Some(folder.join("other.md")));
    let chosen = json!({ "canceled": false, "filePath": PathBuf::from("/b").join("other.md") });
    assert_eq!(opened.said(cx), answered(3, chosen));
    opened.say(save_dialog(4), cx);
    cx.simulate_new_path_selection(|_| None);
    assert_eq!(opened.said(cx), answered(4, json!({ "canceled": true })));
}

#[gpui_kit::test]
async fn addresses_and_files_are_opened_but_no_other_kind_of_address(cx: &mut TestAppContext) {
    let opened = open(cx).await;
    opened.said(cx);
    let refused = |said: Vec<Said>| matches!(said[..], [Said::Answered(_, Err(_))]);
    for bad in ["file:///etc/passwd", "http://a.example", "calc.exe"] {
        assert!(
            refused(opened.say(ask(1, Question::OpenUrl { url: bad.into() }), cx)),
            "{bad}"
        );
    }
    assert_eq!(cx.opened_url(), None);
    let url = String::from("https://a.example/b");
    let said = opened.say(ask(2, Question::OpenUrl { url: url.clone() }), cx);
    assert_eq!((said, cx.opened_url()), (answered(2, Value::Null), Some(url)));
    let said = opened.say(ask(3, Question::OpenPath { path: "/a/b".into() }), cx);
    assert_eq!((said, cx.opened_path()), (answered(3, json!("")), Some("/a/b".into())));
    assert!(refused(opened.say(ask(4, Question::GpuInfo {}), cx)));
    let failed = WindowEvent::Notification { id: 8, event: "failed" };
    assert_eq!(
        opened.say(Heard::Tell(Tell::Notify { id: 8 }), cx),
        [Said::Told(failed)]
    );
}

#[gpui_kit::test]
async fn a_message_is_shown(cx: &mut TestAppContext) {
    let opened = open(cx).await;
    let (title, text) = ("Installation Error".to_owned(), "No Python.".to_owned());
    let message = Tell::Message {
        title: title.clone(),
        text: text.clone(),
    };
    opened.say(Heard::Tell(message), cx);
    assert_eq!(cx.pending_prompt(), Some((title, text)));
    cx.simulate_prompt_answer("OK");
    assert_eq!(opened.said(cx), [], "nobody asked");
}

#[gpui_kit::test]
async fn when_the_other_side_is_gone_it_is_said_and_can_be_started_again(cx: &mut TestAppContext) {
    let opened = open(cx).await;
    assert_eq!(opened.problem(cx), None);
    opened.say(question(1, "Old"), cx);
    opened.say(GONE, cx);
    assert_eq!(
        opened.problem(cx).as_deref(),
        Some("A part of AvaNevis has stopped. (Code 3)")
    );
    let said = opened.act(cx, |window, cx| window.click("start-again", cx));
    assert_eq!(said, [Said::StartedAgain]);
    assert_eq!(opened.problem(cx), None);
    let said = opened.say(Heard::Tell(Tell::Started {}), cx);
    assert!(
        matches!(
            said[..],
            [Said::Told(WindowEvent::Ready {}), Said::Told(WindowEvent::State { .. })]
        ),
        "the new one knows nothing of this window: {said:?}"
    );
    // The old dialog is still there, and the new one counts from 1 again.
    cx.simulate_prompt_answer("Stop and Quit");
    assert_eq!(opened.said(cx), [], "the old dialog answered the new helper");
    opened.say(question(1, "New"), cx);
    cx.simulate_prompt_answer("Keep");
    assert_eq!(opened.said(cx), answered(1, json!({ "response": 0 })));
}

#[gpui_kit::test]
async fn it_can_be_started_again_without_a_mouse(cx: &mut TestAppContext) {
    let opened = open(cx).await;
    opened.say(GONE, cx);
    opened.act(cx, |window, cx| window.press("tab", cx));
    let said = opened.act(cx, |window, cx| window.press("enter", cx));
    assert_eq!(said, [Said::StartedAgain]);
}

#[gpui_kit::test]
async fn without_the_other_side_the_window_closes_at_once(cx: &mut TestAppContext) {
    let opened = open(cx).await;
    opened.say(GONE, cx);
    assert!(opened.close(cx));
    assert_eq!(opened.said(cx), [], "nobody is there to be told");
}

const SILENT: &str = "AvaNevis isn’t answering";

fn wait(time: std::time::Duration, cx: &mut TestAppContext) -> Option<String> {
    cx.executor().advance_clock(time);
    cx.run_until_parked();
    cx.pending_prompt().map(|(title, _)| title)
}

#[gpui_kit::test]
async fn a_helper_that_hangs_can_be_ended_to_leave(cx: &mut TestAppContext) {
    let opened = open(cx).await;
    opened.said(cx);
    opened.close(cx);
    opened.said(cx);
    assert_eq!(wait(SILENCE / 2, cx), None, "it has time to answer");
    opened.close(cx);
    assert_eq!(opened.said(cx), [Said::Told(WindowEvent::Close {})]);
    assert_eq!(
        wait(SILENCE / 2, cx).as_deref(),
        Some(SILENT),
        "a second press starts no new wait"
    );
    cx.simulate_prompt_answer("Close now");
    assert!(opened.said(cx).contains(&Said::Ended));
    opened.say(GONE, cx);
    assert_eq!(opened.problem(cx), None, "it leaves, and does not offer to start again");
}

#[gpui_kit::test]
async fn a_helper_that_hangs_can_be_waited_for(cx: &mut TestAppContext) {
    let opened = open(cx).await;
    opened.close(cx);
    assert_eq!(wait(SILENCE, cx).as_deref(), Some(SILENT));
    cx.simulate_prompt_answer("Wait");
    opened.said(cx);
    assert_eq!(wait(SILENCE * 3, cx), None, "it asks only when somebody wants to leave");
    opened.close(cx);
    assert_eq!(wait(SILENCE, cx).as_deref(), Some(SILENT));
}

#[gpui_kit::test]
async fn a_helper_that_answers_is_never_ended(cx: &mut TestAppContext) {
    let opened = open(cx).await;
    opened.close(cx);
    opened.say(Heard::Tell(Tell::Alive {}), cx);
    assert_eq!(wait(SILENCE * 2, cx), None);
    opened.close(cx);
    assert_eq!(wait(SILENCE, cx).as_deref(), Some(SILENT));
    opened.say(Heard::Tell(Tell::Alive {}), cx);
    cx.simulate_prompt_answer("Close now");
    assert!(
        !opened.said(cx).contains(&Said::Ended),
        "it does what it was told, and may be saving"
    );
}

#[gpui_kit::test]
async fn a_start_again_that_finds_the_library_taken_says_so_and_can_be_tried_again(cx: &mut TestAppContext) {
    let opened = open(cx).await;
    opened.say(GONE, cx);
    let start_again = |opened: &Opened, cx: &mut TestAppContext| {
        let said = opened.act(cx, |window, cx| window.click("start-again", cx));
        assert_eq!(said, [Said::StartedAgain]);
    };
    start_again(&opened, cx);
    opened.say(Heard::Tell(Tell::AlreadyOpen {}), cx);
    opened.say(Heard::Tell(Tell::Ended {}), cx);
    opened.say(GONE, cx);
    let problem = opened.problem(cx).expect("the window stays and says why");
    assert!(problem.contains("already open"), "{problem}");
    start_again(&opened, cx);
    opened.say(Heard::Tell(Tell::Started {}), cx);
    assert_eq!(opened.problem(cx), None);
}

#[gpui_kit::test]
async fn a_start_without_a_word_ends_at_its_limit(cx: &mut TestAppContext) {
    let backend = MadeUp::default();
    let (_other_side, mut heard) = unbounded();
    let given = backend.clone();
    let start = cx.spawn(async move |cx| first_word_in_time(&given, &mut heard, &cx).await);
    cx.run_until_parked();
    wait(START_LIMIT / 2, cx);
    assert!(!start.is_ready());
    wait(START_LIMIT / 2, cx);
    let FirstWord::Failed(reason) = start.await else {
        panic!("it has not started");
    };
    assert!(reason.contains("does not answer"), "{reason}");
    assert_eq!(backend.0.take(), [Said::Ended]);
}

#[gpui_kit::test]
async fn the_first_reason_stays(cx: &mut TestAppContext) {
    let opened = open(cx).await;
    let message = "\"userData\" is missing.".to_owned();
    opened.say(
        Heard::Tell(Tell::Refused {
            message: message.clone(),
        }),
        cx,
    );
    opened.say(GONE, cx);
    assert_eq!(opened.problem(cx), Some(message));
}

#[gpui_kit::test]
async fn an_app_that_ends_as_it_should_says_nothing_about_it(cx: &mut TestAppContext) {
    let opened = open(cx).await;
    opened.say(Heard::Tell(Tell::Ended {}), cx);
    let _ = opened.other_side.unbounded_send(GONE);
    opened.said(cx);
    assert_eq!(opened.problem(cx), None);
}

/// Every new picture costs memory for a second, so what is heard must not make one by itself.
#[gpui_kit::test]
async fn an_event_draws_nothing(cx: &mut TestAppContext) {
    let opened = open(cx).await;
    let changes = Rc::new(Cell::new(0));
    let count = changes.clone();
    cx.update(|cx| {
        cx.observe(&opened.view, move |_, _| count.set(count.get() + 1))
            .detach()
    });
    opened.say(
        Heard::Event {
            channel: "recording-state".into(),
            payload: None,
        },
        cx,
    );
    assert_eq!(changes.get(), 0);
    opened.say(GONE, cx);
    assert_eq!(changes.get(), 1);
}

#[gpui_kit::test]
async fn a_closed_window_leaves_nothing_behind(cx: &mut TestAppContext) {
    cx.update(avanevis_window::prepare);
    let before = cx.update(|cx| cx.leak_detector_snapshot());
    let opened = open(cx).await;
    opened.act(cx, |window, _| window.remove_window());
    drop(opened);
    // GPUI lets go at the end of an update: here of the view, and with it of the host.
    cx.update(|_| {});
    cx.update(|cx| cx.assert_no_new_leaks(&before));
}

#[test]
fn the_first_word_decides_which_window_opens() {
    let word = |heard: Vec<Heard>| block_on(first_word(&mut stream::iter(heard)));
    let event = Heard::Event {
        channel: "a".into(),
        payload: None,
    };
    let started = word(vec![event.clone(), Heard::Tell(Tell::Started {}), GONE]);
    assert_eq!(started, FirstWord::Started(vec![event]), "what came before is kept");
    assert_eq!(
        word(vec![Heard::Tell(Tell::AlreadyOpen {}), GONE]),
        FirstWord::AlreadyOpen
    );
    let message = "no".to_owned();
    let refused = word(vec![
        Heard::Tell(Tell::Refused {
            message: message.clone(),
        }),
        GONE,
    ]);
    assert_eq!(refused, FirstWord::Failed(message));
    let told = Tell::Message {
        title: "Installation Error".into(),
        text: "No Python.".into(),
    };
    let told = word(vec![Heard::Tell(told), Heard::Tell(Tell::Ended {}), GONE]);
    assert_eq!(told, FirstWord::Failed("Installation Error\nNo Python.".into()));
    let silent = word(vec![GONE]);
    assert_eq!(
        silent,
        FirstWord::Failed("A part of AvaNevis has stopped. (Code 3)".into())
    );
}

#[gpui_kit::test]
async fn starting_again_has_the_same_limit(cx: &mut TestAppContext) {
    let opened = open(cx).await;
    for answers in [true, false] {
        opened.say(GONE, cx);
        opened.act(cx, |window, cx| window.click("start-again", cx));
        wait(START_LIMIT / 2, cx);
        if answers {
            opened.say(Heard::Tell(Tell::Started {}), cx);
        }
        wait(START_LIMIT, cx);
        assert_eq!(opened.said(cx).contains(&Said::Ended), !answers);
        assert_eq!(opened.problem(cx).is_some(), !answers);
    }
}
