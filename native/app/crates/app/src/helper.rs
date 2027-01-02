//! The helper of the window: a process of its own that owns recordings, library and models until they are Rust. It is
//! started here and talked to over its standard input and output. Nothing here waits on the thread of the caller.
use std::{
    collections::{HashMap, VecDeque},
    ffi::OsString,
    io::{self, BufRead, BufReader, Read as _, Write as _},
    process::{Child, ChildStdin, Command, Stdio},
    sync::{
        Arc, Condvar, Mutex, MutexGuard, PoisonError,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    thread,
    time::{Duration, Instant},
};

use avanevis_core::{
    backend::{Answer, Backend, Fault, Heard, WindowEvent},
    heard::{self, HeardReceiver, HeardSender},
    line::{self, BadLine, FromHelper, MAX_LINE_BYTES, Start, ToHelper},
};
use futures::{FutureExt as _, channel::oneshot};
use serde_json::Value;

/// The code of a request that the helper can no longer answer.
pub const GONE: &str = "HELPER_GONE";

/// The code of a request refused because the helper is not draining its input.
pub const BUSY: &str = "HELPER_BUSY";

/// Bounds outbound request lines queued for a helper that stopped reading stdin so memory cannot grow without bound.
const OUTBOUND_REQUEST_CAPACITY: usize = 64;

/// Bounds total queued bytes across pending outbound requests so large calls cannot exhaust memory.
const OUTBOUND_REQUEST_MAX_BYTES: usize = MAX_LINE_BYTES;

/// How long to let a helper with broken stdout exit on its own after stdin closes before forcing termination.
const BROKEN_END_GRACE: Duration = Duration::from_secs(2);

/// What is started, and what it is told first.
#[derive(Clone, Debug)]
pub struct Program {
    pub command: OsString,
    pub args: Vec<OsString>,
    pub start: Start,
}

/// Dropping it ends the line. The helper then saves what is running and ends by itself.
pub struct Helper {
    program: Program,
    heard: HeardSender,
    active: SharedSession,
    has_active: Arc<AtomicBool>,
    next_id: AtomicU64,
}

/// The currently active helper session, if any.
type SharedSession = Arc<Mutex<Option<Arc<Session>>>>;

type Waiter = oneshot::Sender<Result<Option<Value>, Fault>>;

enum PushError {
    Busy,
    Closed,
}

struct OutboundState {
    /// Lossless control messages (`Start`, `Ready`, `Close`, `Quit`, `Reopen`, `Notification`, `Answer`, refusals).
    controls: VecDeque<Vec<u8>>,
    /// Latest-only window state (`WindowEvent::State`) so rapid focus/visibility changes never bloat the queue.
    latest_state: Option<Vec<u8>>,
    /// Bounded request messages (`Call`).
    requests: VecDeque<Vec<u8>>,
    request_bytes: usize,
    closed: bool,
}

struct Outbound {
    state: Mutex<OutboundState>,
    ready: Condvar,
}

impl Outbound {
    fn new(start: Option<Vec<u8>>) -> Self {
        let mut controls = VecDeque::new();
        if let Some(bytes) = start {
            controls.push_back(bytes);
        }
        Self {
            state: Mutex::new(OutboundState {
                controls,
                latest_state: None,
                requests: VecDeque::new(),
                request_bytes: 0,
                closed: false,
            }),
            ready: Condvar::new(),
        }
    }

    fn push_control(&self, bytes: Vec<u8>) -> bool {
        let mut state = lock(&self.state);
        if state.closed {
            return false;
        }
        state.controls.push_back(bytes);
        self.ready.notify_one();
        true
    }

    fn push_state(&self, bytes: Vec<u8>) -> bool {
        let mut state = lock(&self.state);
        if state.closed {
            return false;
        }
        state.latest_state = Some(bytes);
        self.ready.notify_one();
        true
    }

    fn push_request(&self, bytes: Vec<u8>) -> Result<(), PushError> {
        let mut state = lock(&self.state);
        if state.closed {
            return Err(PushError::Closed);
        }
        if state.requests.len() >= OUTBOUND_REQUEST_CAPACITY
            || state.request_bytes.saturating_add(bytes.len()) > OUTBOUND_REQUEST_MAX_BYTES
        {
            return Err(PushError::Busy);
        }
        state.request_bytes += bytes.len();
        state.requests.push_back(bytes);
        self.ready.notify_one();
        Ok(())
    }

    fn pop(&self) -> Option<Vec<u8>> {
        let mut state = lock(&self.state);
        loop {
            if state.closed {
                return None;
            }
            if let Some(bytes) = state.controls.pop_front() {
                return Some(bytes);
            }
            if let Some(bytes) = state.latest_state.take() {
                return Some(bytes);
            }
            if let Some(bytes) = state.requests.pop_front() {
                state.request_bytes -= bytes.len();
                return Some(bytes);
            }
            state = self.ready.wait(state).unwrap_or_else(PoisonError::into_inner);
        }
    }

    fn close(&self) {
        let mut state = lock(&self.state);
        state.closed = true;
        state.controls.clear();
        state.latest_state = None;
        state.requests.clear();
        state.request_bytes = 0;
        self.ready.notify_all();
    }
}

/// One helper process lifecycle. Owning its own process, outbound queue, waiters and stop flag prevents a restarted
/// session from clobbering or killing a previous session that is still finishing `wait_for_end`.
struct Session {
    outbound: Outbound,
    waiting: Mutex<Option<HashMap<u64, Waiter>>>,
    process: Mutex<Option<Child>>,
    stop_requested: AtomicBool,
    closed: AtomicBool,
}

impl Session {
    fn new(start: Option<Vec<u8>>) -> Self {
        Self {
            outbound: Outbound::new(start),
            waiting: Mutex::new(Some(HashMap::new())),
            process: Mutex::new(None),
            stop_requested: AtomicBool::new(false),
            closed: AtomicBool::new(false),
        }
    }

    fn is_closed(&self) -> bool {
        self.closed.load(Ordering::Acquire)
    }

    fn close(&self) {
        self.closed.store(true, Ordering::Release);
        self.outbound.close();
        // Every waiting request gets its error from this, and the input of the helper is closed.
        lock(&self.waiting).take();
    }

    fn kill_running(&self) {
        if let Some(Err(error)) = lock(&self.process).as_mut().map(Child::kill) {
            eprintln!("The helper could not be ended: {error}");
        }
    }
}

impl Helper {
    /// Comes back at once. What the helper says, and that it could not be started, is heard in the receiver.
    pub fn start(program: Program) -> (Self, HeardReceiver) {
        let (heard, hears) = heard::channel();
        let helper = Self {
            program,
            heard,
            active: SharedSession::default(),
            has_active: Arc::new(AtomicBool::new(false)),
            next_id: AtomicU64::new(1),
        };
        helper.start_again();
        (helper, hears)
    }

    fn current_session(&self) -> Option<Arc<Session>> {
        if !self.has_active.load(Ordering::Acquire) {
            return None;
        }
        lock(&self.active)
            .as_ref()
            .filter(|session| !session.is_closed())
            .cloned()
    }

    fn send(&self, message: &ToHelper, latest_only_state: bool) {
        let Some(session) = self.current_session() else {
            return;
        };
        let Some(bytes) = message.to_line() else {
            return;
        };
        // Without a helper there is nobody to tell. The window hears that from `Heard::Gone`.
        if latest_only_state {
            session.outbound.push_state(bytes);
        } else {
            session.outbound.push_control(bytes);
        }
    }
}

impl Drop for Helper {
    fn drop(&mut self) {
        self.has_active.store(false, Ordering::Release);
        if let Some(session) = lock(&self.active).take() {
            session.close();
        }
    }
}

impl Backend for Helper {
    fn call(&self, channel: &str, args: Vec<Value>) -> Answer {
        let gone = || Fault {
            message: "This part of AvaNevis is not running.".into(),
            code: Some(GONE.into()),
        };
        let Some(session) = self.current_session() else {
            return futures::future::ready(Err(gone())).boxed();
        };
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let Some(bytes) = (ToHelper::Call {
            id,
            channel,
            args: &args,
        })
        .to_line() else {
            return futures::future::ready(Err(Fault::new("The request is too large to be sent."))).boxed();
        };
        let (sender, receiver) = oneshot::channel();
        {
            let mut waiting = lock(&session.waiting);
            let Some(map) = waiting.as_mut() else {
                return futures::future::ready(Err(gone())).boxed();
            };
            map.insert(id, sender);
        }
        match session.outbound.push_request(bytes) {
            Ok(()) => receiver
                .map(move |result| result.unwrap_or_else(|_| Err(gone())))
                .boxed(),
            Err(PushError::Busy) => {
                if let Some(map) = lock(&session.waiting).as_mut() {
                    map.remove(&id);
                }
                futures::future::ready(Err(Fault {
                    message: "AvaNevis is busy and cannot take this request right now.".into(),
                    code: Some(BUSY.into()),
                }))
                .boxed()
            }
            Err(PushError::Closed) => {
                if let Some(map) = lock(&session.waiting).as_mut() {
                    map.remove(&id);
                }
                futures::future::ready(Err(gone())).boxed()
            }
        }
    }

    fn tell(&self, event: WindowEvent) {
        let latest_only_state = matches!(event, WindowEvent::State { .. });
        self.send(&ToHelper::Window(event), latest_only_state);
    }

    fn answer(&self, question: u64, answer: Result<Value, Fault>) {
        self.send(&ToHelper::Answer { question, answer }, false);
    }

    fn start_again(&self) {
        let start_bytes = ToHelper::Start(&self.program.start).to_line();
        let session = Arc::new(Session::new(start_bytes));
        {
            let mut active = lock(&self.active);
            if active.as_ref().is_some_and(|current| !current.is_closed()) {
                return;
            }
            *active = Some(Arc::clone(&session));
            self.has_active.store(true, Ordering::Release);
        }
        let (program, heard, active, has_active) = (
            self.program.clone(),
            self.heard.clone(),
            self.active.clone(),
            self.has_active.clone(),
        );
        // Starting a process can take a moment too, so the thread that reads also does this.
        thread::spawn(move || {
            let gone = match spawn(&program) {
                Ok((child, input, output)) => {
                    *lock(&session.process) = Some(child);
                    if session.stop_requested.load(Ordering::SeqCst) {
                        session.kill_running();
                    }
                    listen(&session, input, output, &heard, &active, &has_active)
                }
                Err(error) => {
                    session.close();
                    clear_active(&active, &has_active, &session);
                    Heard::Gone {
                        code: None,
                        problem: Some(format!("{}: {error}", program.command.to_string_lossy())),
                    }
                }
            };
            let _ = heard.send(gone);
        });
    }

    fn end(&self) {
        if let Some(session) = lock(&self.active).clone() {
            session.stop_requested.store(true, Ordering::SeqCst);
            session.kill_running();
        }
    }
}

fn clear_active(active: &SharedSession, has_active: &AtomicBool, session: &Arc<Session>) {
    let mut guard = lock(active);
    if guard.as_ref().is_some_and(|current| Arc::ptr_eq(current, session)) {
        *guard = None;
        has_active.store(false, Ordering::Release);
    }
}

/// A thread that panics while it holds the lock leaves nothing half done here.
fn lock<T>(shared: &Mutex<T>) -> MutexGuard<'_, T> {
    shared.lock().unwrap_or_else(PoisonError::into_inner)
}

fn spawn(program: &Program) -> io::Result<(Child, ChildStdin, impl io::Read + use<>)> {
    let mut command = Command::new(&program.command);
    command
        .args(&program.args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        // What a person has set for their own Node must not change ours.
        .env_remove("NODE_OPTIONS")
        .env_remove("NODE_PATH");
    #[cfg(windows)]
    {
        /// Else a console window appears for a moment.
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        std::os::windows::process::CommandExt::creation_flags(&mut command, CREATE_NO_WINDOW);
    }
    let mut child = command.spawn()?;
    match (child.stdin.take(), child.stdout.take()) {
        (Some(input), Some(output)) => Ok((child, input, output)),
        _ => Err(io::ErrorKind::BrokenPipe.into()),
    }
}

/// Reads until the line ends, and then waits for the end of the process: it may still have a recording to save, and
/// until then it has the library.
fn listen(
    session: &Arc<Session>,
    mut input: ChildStdin,
    output: impl io::Read,
    heard: &HeardSender,
    active: &SharedSession,
    has_active: &AtomicBool,
) -> Heard {
    let writer_session = Arc::clone(session);
    thread::spawn(move || {
        while let Some(line) = writer_session.outbound.pop() {
            if input.write_all(&line).is_err() {
                break;
            }
        }
    });
    let broken = match read_all(output, heard, session) {
        Ok(()) => false,
        Err(problem) => {
            eprintln!("The line to the helper is broken: {problem}");
            true
        }
    };
    session.close();
    let code = wait_for_end(session, broken);
    clear_active(active, has_active, session);
    Heard::Gone { code, problem: None }
}

/// The code of its end. Looks again and again, because a process that is waited for could not be ended meanwhile.
/// Only escalates (kills) when `escalate_on_hang` is true (broken/corrupt stdout) and the child fails to exit within
/// `BROKEN_END_GRACE`; normal EOF is never force-killed because a recording may still be saving.
fn wait_for_end(session: &Session, escalate_on_hang: bool) -> Option<i32> {
    let started = Instant::now();
    let mut killed = false;
    let mut wait = Duration::from_millis(20);
    loop {
        {
            let mut running = lock(&session.process);
            match running.as_mut().map(Child::try_wait) {
                Some(Ok(None)) => {
                    if escalate_on_hang && !killed && started.elapsed() >= BROKEN_END_GRACE {
                        killed = true;
                        if let Some(Err(error)) = running.as_mut().map(Child::kill) {
                            eprintln!("The helper could not be ended: {error}");
                        }
                    }
                }
                ended => {
                    *running = None;
                    return ended.and_then(Result::ok).flatten().and_then(|status| status.code());
                }
            }
        }
        thread::sleep(wait);
        wait = match wait.as_millis() {
            ..=20 => Duration::from_millis(50),
            _ => Duration::from_millis(100),
        };
    }
}

fn read_all(output: impl io::Read, heard: &HeardSender, session: &Session) -> Result<(), String> {
    /// What is kept between two lines. A large answer is rare.
    const KEPT_BYTES: usize = 1024 * 1024;
    let mut output = BufReader::new(output);
    let mut bytes = Vec::new();
    loop {
        bytes.clear();
        bytes.shrink_to(KEPT_BYTES);
        // One more than allowed, to see that it is too long, and the end of the line.
        let most = MAX_LINE_BYTES as u64 + 2;
        output
            .by_ref()
            .take(most)
            .read_until(b'\n', &mut bytes)
            .map_err(|error| error.to_string())?;
        if bytes.pop_if(|last| *last == b'\n').is_none() && bytes.len() <= MAX_LINE_BYTES {
            // The helper is gone, maybe in the middle of a line.
            return Ok(());
        }
        if bytes.len() > MAX_LINE_BYTES {
            return Err("a line is too long".into());
        }
        match line::read(&bytes) {
            Ok(None) => {}
            Ok(Some(FromHelper::Answer { id, result })) => {
                let waiting = lock(&session.waiting).as_mut().and_then(|map| map.remove(&id));
                // Who asked may have stopped waiting.
                let _ = waiting.map(|waiting| waiting.send(result));
            }
            Ok(Some(FromHelper::Heard(what))) => {
                let _ = heard.send(what);
            }
            Err(BadLine::Unknown { question, why }) => {
                eprintln!("The helper said something unknown: {why}");
                if let Some(question) = question {
                    let answer = Err(Fault::new("The window does not know this question."));
                    if let Some(bytes) = (ToHelper::Answer { question, answer }).to_line() {
                        session.outbound.push_control(bytes);
                    }
                }
            }
            Err(BadLine::Broken) => return Err("a line is no message".into()),
        }
    }
}
