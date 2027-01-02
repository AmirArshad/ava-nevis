//! The helper of the window: a process of its own that owns recordings, library and models until they are Rust. It is
//! started here and talked to over its standard input and output. Nothing here waits on the thread of the caller.
use std::{
    collections::HashMap,
    ffi::OsString,
    io::{self, BufRead, BufReader, Read as _, Write as _},
    process::{Child, ChildStdin, Command, Stdio},
    sync::{
        Arc, Mutex, MutexGuard, PoisonError,
        mpsc::{self, Receiver, Sender},
    },
    thread,
    time::Duration,
};

use avanevis_core::{
    backend::{Answer, Backend, Fault, Heard, WindowEvent},
    line::{self, BadLine, FromHelper, MAX_LINE_BYTES, Start, ToHelper},
};
use futures::{
    FutureExt as _,
    channel::{
        mpsc::{UnboundedReceiver, UnboundedSender, unbounded},
        oneshot,
    },
};
use serde_json::Value;

/// The code of a request that the helper can no longer answer.
pub const GONE: &str = "HELPER_GONE";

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
    heard: UnboundedSender<Heard>,
    line: SharedLine,
    process: Process,
}

/// None while no helper runs.
type SharedLine = Arc<Mutex<Option<Line>>>;

struct Line {
    /// Whole lines for the thread that writes. When this is dropped, the input of the helper is closed.
    out: Sender<Vec<u8>>,
    waiting: HashMap<u64, oneshot::Sender<Result<Option<Value>, Fault>>>,
    last_id: u64,
}

/// The process, from its start until it has ended. It can still run when its line is gone.
type Process = Arc<Mutex<Option<Child>>>;

impl Helper {
    /// Comes back at once. What the helper says, and that it could not be started, is heard in the receiver.
    pub fn start(program: Program) -> (Self, UnboundedReceiver<Heard>) {
        let (heard, hears) = unbounded();
        let helper = Self {
            program,
            heard,
            line: SharedLine::default(),
            process: Process::default(),
        };
        helper.start_again();
        (helper, hears)
    }

    fn send(&self, message: &ToHelper) {
        // Without a helper there is nobody to tell. The window hears that from `Heard::Gone`.
        if let Some(line) = lock(&self.line).as_ref() {
            write(line, message);
        }
    }
}

impl Drop for Helper {
    fn drop(&mut self) {
        lock(&self.line).take();
    }
}

impl Backend for Helper {
    fn call(&self, channel: &str, args: Vec<Value>) -> Answer {
        let gone = || Fault {
            message: "This part of AvaNevis is not running.".into(),
            code: Some(GONE.into()),
        };
        let (sender, receiver) = oneshot::channel();
        {
            let mut line = lock(&self.line);
            let Some(line) = line.as_mut() else {
                return futures::future::ready(Err(gone())).boxed();
            };
            let id = line.last_id + 1;
            let message = ToHelper::Call {
                id,
                channel,
                args: &args,
            };
            if !write(line, &message) {
                return futures::future::ready(Err(Fault::new("The request is too large to be sent."))).boxed();
            }
            line.last_id = id;
            line.waiting.insert(id, sender);
        }
        receiver
            .map(move |result| result.unwrap_or_else(|_| Err(gone())))
            .boxed()
    }

    fn tell(&self, event: WindowEvent) {
        self.send(&ToHelper::Window(event));
    }

    fn answer(&self, question: u64, answer: Result<Value, Fault>) {
        self.send(&ToHelper::Answer { question, answer });
    }

    fn start_again(&self) {
        let (out, lines) = mpsc::channel();
        {
            let mut line = lock(&self.line);
            if line.is_some() {
                return;
            }
            let new = Line {
                out,
                waiting: HashMap::new(),
                last_id: 0,
            };
            write(&new, &ToHelper::Start(&self.program.start));
            *line = Some(new);
        }
        let (program, heard, line) = (self.program.clone(), self.heard.clone(), self.line.clone());
        let process = self.process.clone();
        // Starting a process can take a moment too, so the thread that reads also does this.
        thread::spawn(move || {
            let gone = match spawn(&program) {
                Ok((child, input, output)) => {
                    *lock(&process) = Some(child);
                    listen(&process, input, output, lines, &heard, &line)
                }
                Err(error) => {
                    lock(&line).take();
                    Heard::Gone {
                        code: None,
                        problem: Some(format!("{}: {error}", program.command.to_string_lossy())),
                    }
                }
            };
            let _ = heard.unbounded_send(gone);
        });
    }

    fn end(&self) {
        if let Some(Err(error)) = lock(&self.process).as_mut().map(Child::kill) {
            eprintln!("The helper could not be ended: {error}");
        }
    }
}

/// A thread that panics while it holds the lock leaves nothing half done here.
fn lock<T>(shared: &Mutex<T>) -> MutexGuard<'_, T> {
    shared.lock().unwrap_or_else(PoisonError::into_inner)
}

/// False when the message is too long. A helper that is gone is noticed by the thread that reads.
fn write(line: &Line, message: &ToHelper) -> bool {
    let Some(bytes) = message.to_line() else {
        return false;
    };
    let _ = line.out.send(bytes);
    true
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
    process: &Process,
    mut input: ChildStdin,
    output: impl io::Read,
    lines: Receiver<Vec<u8>>,
    heard: &UnboundedSender<Heard>,
    line: &SharedLine,
) -> Heard {
    thread::spawn(move || {
        for line in lines {
            if input.write_all(&line).is_err() {
                break;
            }
        }
    });
    if let Err(problem) = read_all(output, heard, line) {
        eprintln!("The line to the helper is broken: {problem}");
    }
    // Every waiting request gets its error from this, and the input of the helper is closed.
    lock(line).take();
    Heard::Gone {
        code: wait_for_end(process),
        problem: None,
    }
}

/// The code of its end. Looks again and again, because a process that is waited for could not be ended meanwhile.
fn wait_for_end(process: &Process) -> Option<i32> {
    loop {
        {
            let mut running = lock(process);
            match running.as_mut().map(Child::try_wait) {
                Some(Ok(None)) => {}
                ended => {
                    *running = None;
                    return ended.and_then(Result::ok).flatten().and_then(|status| status.code());
                }
            }
        }
        thread::sleep(Duration::from_millis(20));
    }
}

fn read_all(output: impl io::Read, heard: &UnboundedSender<Heard>, line: &SharedLine) -> Result<(), String> {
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
                let waiting = lock(line).as_mut().and_then(|line| line.waiting.remove(&id));
                // Who asked may have stopped waiting.
                let _ = waiting.map(|waiting| waiting.send(result));
            }
            Ok(Some(FromHelper::Heard(what))) => {
                let _ = heard.unbounded_send(what);
            }
            Err(BadLine::Unknown { question, why }) => {
                eprintln!("The helper said something unknown: {why}");
                if let (Some(question), Some(line)) = (question, lock(line).as_ref()) {
                    let answer = Err(Fault::new("The window does not know this question."));
                    write(line, &ToHelper::Answer { question, answer });
                }
            }
            Err(BadLine::Broken) => return Err("a line is no message".into()),
        }
    }
}
