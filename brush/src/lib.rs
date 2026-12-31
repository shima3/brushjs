// brushroom of ShlJS (docs/PLAN-ja.md 5.54): brush, a bash-compatible shell
// in Rust (https://github.com/reubeno/brush, MIT), in a Node.js addon.
//
// One brush shell lives as long as the process, in a thread of its own with
// a tokio runtime; `run` sends it the text of a command and gives a promise
// of its status. Its variables and functions stay from one call to the
// next; its working directory and environment are made those of ShlJS at
// each call (5.54, decisions 3 and 4). `get`, `set` and `unset` read and
// write its variables between the runs (brush.NAME, 5.54 stage 2): they
// wait for the thread, which is idle then, as ShlJS sees to.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::future::Future;
use std::sync::atomic::{AtomicBool, AtomicI32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::task::Poll;

use brush_builtins::{BuiltinSet, ShellBuilderExt};
use brush_core::builtins::{Builtin, ContentOptions, ContentType, DeclarationRole, Invocation, ParseArgs, Registration, UsageError};
use brush_core::extensions::{DefaultErrorFormatter, DefaultProcessLauncher, DefaultTaskSpawner, ErrorFormatter, ProcessLauncher, ShellExtensions, ShellExtensionsImpl, TaskSpawner};
use brush_core::processes::{ChildProcess, LaunchRequest, ProcessGroup, ProcessWaitResult};
use brush_core::tasks::TaskHandle;
use brush_core::variables::{ShellValue, ShellVariable};
use brush_core::{CommandArg, ExecutionContext, ExecutionResult, SourceInfo};
use napi::bindgen_prelude::*;
use napi::JsDeferred;
use napi_derive::napi;

type Done = JsDeferred<i32, Box<dyn FnOnce(Env) -> Result<i32> + Send>>;

use pipes::Waiting;

struct Job {
  text: String,
  cwd: String,
  env: Vec<(String, String)>,
  // NAME=value before brushroom (PLAN 5.54 stage 3): exported for this
  // text only.
  extra: Vec<(String, String)>,
  // The ends of the pipes that the text gets as its standard input, output
  // and error (|$, <$, >$, 2>$); None for those of ShlJS.
  files: [Option<brush_core::openfiles::OpenFile>; 3],
  // On Windows, the named pipes among files, which ShlJS connects to: the
  // text waits for that before it runs.
  connect: Vec<Waiting>,
  stop: Arc<Stop>,
  done: Done,
}

// How a text is stopped: by Ctrl-C (interrupt) or by its BrushRun (stop),
// also before it begins.
struct Stop {
  stopped: AtomicBool,
  notify: tokio::sync::Notify,
  // The names of the named pipes of the text (Windows), which the text may
  // be waiting on.
  pipes: Vec<String>,
}

impl Stop {
  // Stops the text: also its wait for ShlJS to connect to its named pipes
  // (Windows), which a client of the addon's own ends (M4's review of
  // shima3/shljs#257).
  fn stop(&self) {
    self.notify.notify_one();
    for name in &self.pipes {
      pipes::unblock(name);
    }
  }
}

// A variable as JavaScript gets and gives it: kind is "string" (value),
// "indexed" or "assoc" (keys and values, the indices as strings).
#[napi(object)]
pub struct BrushValue {
  pub kind: String,
  pub value: Option<String>,
  pub keys: Option<Vec<String>>,
  pub values: Option<Vec<String>>,
}

// What to do with a variable: read it, write it, or unset it; or read the
// working directory of the shell (Cwd, with no name).
enum VarOp {
  Get,
  Cwd,
  Set(BrushValue),
  Unset,
}

type VarReply = std::sync::mpsc::Sender<std::result::Result<Option<BrushValue>, String>>;

enum Msg {
  Run(Job),
  Var(String, VarOp, VarReply),
  Names(std::sync::mpsc::Sender<Vec<String>>),
  Exported(std::sync::mpsc::Sender<Vec<String>>),
}

// Set by SIGINT (Ctrl-C) or `interrupt` while a text runs.
static INTERRUPTED: AtomicBool = AtomicBool::new(false);

// The number of the text that runs, or ran last: 1, 2, ...
static TEXT: AtomicU64 = AtomicU64::new(0);

// The number of the text that SIGINT came to, until `interrupt` hears of it.
static SIGINT_TEXT: AtomicU64 = AtomicU64::new(0);

tokio::task_local! {
  // The number of the text that a future of brush belongs to, 0 for what
  // brush runs in the background (&), and whether it is that of run_text, not
  // of a thread of Spawner.
  static OWN_TEXT: (u64, bool);

  // The number of the text whose <(...) or >(...) a future of brush belongs
  // to, 0 for none.
  static SUBSTITUTION: u64;
}

// The process that the future of run_text started last.
static LAST_CHILD: AtomicI32 = AtomicI32::new(0);

// Whether the text has started a process, or anything in the background.
static STARTED: AtomicBool = AtomicBool::new(false);

// The Stop of the text that runs, which `interrupt` wakes.
static RUNNING: Mutex<Option<Arc<Stop>>> = Mutex::new(None);

static JOBS: OnceLock<Mutex<tokio::sync::mpsc::UnboundedSender<Msg>>> = OnceLock::new();

// Whether the last text called exit, not in a subshell. The status alone
// does not tell: brush ends a shell that is not interactive on an error too,
// as of the syntax, and the status of both has 256 added.
static EXITED: AtomicBool = AtomicBool::new(false);

// The shell of brush, with Errors, Launcher and Spawner.
type Extensions = ShellExtensionsImpl<Errors, Launcher, Spawner>;
type Shell = brush_core::Shell<Extensions>;

// Starts the commands as brush does, but makes brush wait once before it
// looks whether the command has ended. A command that Ctrl-C ends while it
// starts has ended by then, and brush would go on to the next command at
// once, before run_text or Spawner looks for Ctrl-C (M1 in #20). No budget of tokio is
// left after this, so the first look at the command only wakes the run again.
// After Ctrl-C, no command starts: see Checked.
#[derive(Clone, Default)]
struct Launcher(DefaultProcessLauncher);

impl ProcessLauncher for Launcher {
  fn spawn(&self, request: LaunchRequest) -> std::io::Result<ChildProcess> {
    end_substitution();
    if text_is_over() {
      return Ok(ChildProcess::from_future(never()));
    }
    // One in a process group of its own (set -m) does not get Ctrl-C.
    let background = own_text() == 0 && request.process_group == ProcessGroup::Inherit;
    let child = self.0.spawn(request);
    if own_text() != 0 {
      STARTED.store(true, Ordering::SeqCst);
    }
    if OWN_TEXT.try_with(|(_, main)| *main).unwrap_or(false) {
      let pid = child.as_ref().ok().and_then(ChildProcess::pid);
      LAST_CHILD.store(pid.unwrap_or(0), Ordering::SeqCst);
    }
    let mut cx = std::task::Context::from_waker(std::task::Waker::noop());
    // The budget is 128; the loop ends too where there is no limit.
    for _ in 0..1024 {
      if std::pin::pin!(tokio::task::coop::consume_budget()).poll(&mut cx).is_pending() {
        break;
      }
    }
    match substitution_text() {
      0 if background => child.map(|c| ChildProcess::from_future(ended_beside(c, 0))),
      0 => child,
      text => child.map(|c| ChildProcess::from_future(ended_beside(c, text))),
    }
  }

  fn exec(&self, request: LaunchRequest) -> std::io::Error {
    self.0.exec(request)
  }
}

// The number of the text that the future that runs belongs to (OWN_TEXT).
fn own_text() -> u64 {
  OWN_TEXT.try_with(|(n, _)| *n).unwrap_or(0)
}

// The number of the text whose <(...) or >(...) runs (SUBSTITUTION).
fn substitution_text() -> u64 {
  SUBSTITUTION.try_with(|n| *n).unwrap_or(0)
}

// Waits for a command that runs next to the text: of the <(...) or >(...) of the
// text of that number, or in the background (&, 0). When Ctrl-C ended it, the
// handler of SIGINT may not have run yet, and nothing but the thread that reaps
// the command sees how it ended. So that thread waits for the handler here, before
// what waits for it goes on: a read would return when brush closes the pipe
// (#35), and a wait when the job ends (#37), and brush would open the files of
// the next command. The thread of a <(...) then ends, by unwinding (see
// Spawner); what is in the background goes on. A command that ended by a SIGINT
// of its own is only waited for a little longer.
// brush does not get the process ID, so a command that Ctrl-Z stopped is not in
// the jobs of the <(...) or of what is in the background, which nobody can ask
// for them.
async fn ended_beside(mut child: ChildProcess, substitution: u64) -> std::io::Result<ExecutionResult> {
  let result = match child.wait().await.map_err(std::io::Error::other)? {
    ProcessWaitResult::Completed(result) => result,
    ProcessWaitResult::Stopped => return Ok(ExecutionResult::stopped()),
  };
  // 128 and the number of SIGINT: the handler may run later than this.
  if u8::from(result.exit_code) == 130 {
    // What is in the background may belong to a text before the one that runs.
    let text = if substitution != 0 { substitution } else { TEXT.load(Ordering::SeqCst) };
    for _ in 0..50 {
      if INTERRUPTED.load(Ordering::SeqCst) || text != TEXT.load(Ordering::SeqCst) {
        break;
      }
      std::thread::sleep(std::time::Duration::from_millis(1));
    }
  }
  end_substitution();
  Ok(result)
}

// Ends the thread of a <(...) or >(...), by unwinding (see Spawner), when Ctrl-C
// has stopped the text that it belongs to. One of a text that is over goes on.
fn end_substitution() {
  let text = substitution_text();
  if text != 0 && text == TEXT.load(Ordering::SeqCst) && INTERRUPTED.load(Ordering::SeqCst) {
    std::panic::resume_unwind(Box::new("Ctrl-C"));
  }
}

// Whether what runs belongs to a text that is over, or that Ctrl-C has
// stopped after it started a process: a loop of built-in commands alone
// (while :; do :; done) still ends by a second Ctrl-C, as ShlJS tells the user.
// False for what runs in the background. TEXT is looked at last, as run_job
// changes it before it clears the others.
fn text_is_over() -> bool {
  let own = own_text();
  own != 0 && (STARTED.load(Ordering::SeqCst) && INTERRUPTED.load(Ordering::SeqCst) || own != TEXT.load(Ordering::SeqCst))
}

// Does not end, but wakes the run, so that run_text or Spawner looks for
// Ctrl-C, and drops it.
async fn never<T>() -> T {
  std::future::poll_fn(|cx| {
    cx.waker().wake_by_ref();
    Poll::Pending
  })
  .await
}

// Whether Ctrl-C was pressed while the text runs. The flag may not be set
// yet when a child has ended by SIGINT: the handler runs on any thread of the
// process, which may run later than this one (shima3/shljs#264). So it is
// waited for, before brush reaps the child and goes on, or the text ends and
// the handler would stop the next one. A command of the text
// that ended by a SIGINT of its own (kill -INT $$) counts as Ctrl-C too, but,
// as in bash, not one in $(...) or before a |.
fn ctrl_c() -> bool {
  if INTERRUPTED.load(Ordering::SeqCst) {
    return true;
  }
  let Some((pid, first)) = sigint::child_ended_by_it() else {
    return false;
  };
  let of_text = pid == LAST_CHILD.load(Ordering::SeqCst);
  if first || of_text {
    for _ in 0..50 {
      std::thread::sleep(std::time::Duration::from_millis(1));
      if INTERRUPTED.load(Ordering::SeqCst) {
        return true;
      }
    }
  }
  if of_text {
    INTERRUPTED.store(true, Ordering::SeqCst);
  }
  INTERRUPTED.load(Ordering::SeqCst)
}

// brush runs $(...) and the stages of a pipeline in threads of
// their own, which reap their commands: run_text does not see how those
// ended, and does not stop the threads when it drops the text. So each looks
// for Ctrl-C itself, wakes run_text and ends, by unwinding, as its future has
// no result to give; no message is written, and brush drops what it holds. A
// thread of a text that is over ends too, and leaves the next text alone. What
// runs in the background goes on. What brush starts next to the caller (&,
// <(...), >(...)) gets a thread too: a built-in command that waits for its input
// (read, mapfile) holds its thread, and in the same thread, what writes to it
// never ran (read v < <(echo a)). Ctrl-C ends what is in <(...) and >(...), as
// far as it is not in a thread of its own: such a read waits for its end, and
// looks for nothing else. brush does not say what it starts, but the type of the
// future has the name of the function that made it.
#[derive(Clone, Default)]
struct Spawner(DefaultTaskSpawner);

thread_local! {
  // Whether brush has written an error of the syntax in this thread, which is
  // that of one shell or subshell: see Checked.
  static SYNTAX_ERROR: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

// The errors as brush writes them, but none of a thread that Spawner ended,
// which brush may see just before run_text drops the text.
#[derive(Clone, Default)]
struct Errors(DefaultErrorFormatter);

impl ErrorFormatter for Errors {
  fn format_error(&self, error: &brush_core::Error, shell: &brush_core::Shell<impl ShellExtensions>) -> String {
    if INTERRUPTED.load(Ordering::SeqCst) && matches!(error.kind(), brush_core::ErrorKind::TaskError(_)) {
      return String::new();
    }
    if matches!(error.kind(), brush_core::ErrorKind::ParseError(..)) {
      SYNTAX_ERROR.set(true);
    }
    self.0.format_error(error, shell)
  }
}

impl TaskSpawner for Spawner {
  fn spawn<F>(&self, future: F) -> TaskHandle<F::Output>
  where
    F: Future + Send + 'static,
    F::Output: Send + 'static,
  {
    let own = own_text();
    // A read that waited for <(...) ends when Ctrl-C has ended what is in it.
    if own != 0 {
      STARTED.store(true, Ordering::SeqCst);
    }
    // One in another <(...) belongs to the same text: without a look of its own,
    // a command in it that started just after Ctrl-C went on, and the read that
    // waited for it held the thread of the outer one (S5 in #36).
    let own = if own != 0 { own } else { substitution_text() };
    let substitution = own != 0 && std::any::type_name::<F>().contains("setup_process_substitution");
    let future = OWN_TEXT.scope((0, false), async move {
      if !substitution {
        return future.await;
      }
      let mut future = std::pin::pin!(future);
      let mut look = tokio::time::interval(std::time::Duration::from_millis(50));
      std::future::poll_fn(|cx| {
        while look.poll_tick(cx).is_ready() {}
        if own == TEXT.load(Ordering::SeqCst) && ctrl_c() {
          std::panic::resume_unwind(Box::new("Ctrl-C"));
        }
        future.as_mut().poll(cx)
      })
      .await
    });
    let future = SUBSTITUTION.scope(if substitution { own } else { 0 }, future);
    let runtime = beside();
    let task = runtime.spawn_blocking(move || runtime.block_on(future));
    TaskHandle::from_future(async move { task.await.map_err(|e| brush_core::ErrorKind::TaskError(Box::new(e)).into()) })
  }

  fn spawn_blocking<F>(&self, future: F) -> impl Future<Output = TaskHandle<F::Output>> + Send + use<F>
  where
    F: Future + Send + 'static,
    F::Output: Send + Sync + 'static,
  {
    let own = own_text();
    let substitution = substitution_text();
    let future = SUBSTITUTION.scope(substitution, future);
    self.0.spawn_blocking(OWN_TEXT.scope((own, false), async move {
      let mut future = std::pin::pin!(future);
      std::future::poll_fn(|cx| {
        if own != 0 && own != TEXT.load(Ordering::SeqCst) {
          std::panic::resume_unwind(Box::new("Ctrl-C"));
        }
        // In a <(...) of a text that is over, it goes on, as the <(...) does.
        if substitution != 0 && substitution == TEXT.load(Ordering::SeqCst) && ctrl_c() {
          std::panic::resume_unwind(Box::new("Ctrl-C"));
        }
        if own != 0 && ctrl_c() {
          if let Some(stop) = RUNNING.lock().unwrap().as_ref() {
            stop.notify.notify_one();
          }
          std::panic::resume_unwind(Box::new("Ctrl-C"));
        }
        future.as_mut().poll(cx)
      })
      .await
    }))
  }
}

// The exit of brush, which Exit runs.
static BRUSH_EXIT: OnceLock<Registration<Extensions>> = OnceLock::new();

// The built-in exit: that of brush, but for setting EXITED.
struct Exit(Vec<CommandArg>);

impl ParseArgs for Exit {
  fn content(name: &str, content_type: ContentType, options: &ContentOptions) -> std::result::Result<String, brush_core::Error> {
    BRUSH_EXIT.get().map_or_else(|| Ok(String::new()), |e| e.content(name, content_type, options))
  }

  fn parse(invocation: Invocation<'_>) -> std::result::Result<Self, UsageError> {
    let mut args = vec![CommandArg::from(invocation.name())];
    args.extend(invocation.into_args());
    Ok(Self(args))
  }
}

impl Builtin<Extensions> for Exit {
  type Error = brush_core::Error;

  async fn execute(self, context: ExecutionContext<'_, Extensions>) -> std::result::Result<ExecutionResult, Self::Error> {
    let subshell = context.shell.is_subshell();
    let Some(exit) = BRUSH_EXIT.get() else {
      return Ok(ExecutionResult::success());
    };
    let result = exit.execute(context, self.0).await?;
    if result.is_exit() && !subshell {
      EXITED.store(true, Ordering::SeqCst);
    }
    Ok(result)
  }
}

// Puts Exit in the place of the exit of brush.
fn watch_exit(shell: &mut Shell) {
  let Some(exit) = shell.builtins().get("exit").cloned() else {
    return;
  };
  let special = exit.is_special();
  if BRUSH_EXIT.set(exit).is_ok() {
    let ours = Registration::of::<Exit>();
    shell.builtins_mut().register("exit", if special { ours.special() } else { ours });
  }
}

// An error of a built-in command that Read or Checked runs. It has the name of the
// command already, which brush puts before that of Read or Checked again.
#[derive(Debug)]
struct InnerError(brush_core::Error);

impl std::fmt::Display for InnerError {
  fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
    match self.0.kind() {
      brush_core::ErrorKind::BuiltinError(e, _) => e.fmt(f),
      _ => self.0.fmt(f),
    }
  }
}

impl std::error::Error for InnerError {}

impl From<&InnerError> for brush_core::ExecutionExitCode {
  fn from(e: &InnerError) -> Self {
    Self::from(&e.0)
  }
}

impl brush_core::BuiltinError for InnerError {
  fn as_io_error(&self) -> Option<&std::io::Error> {
    self.0.as_io_error()
  }
}

// The built-in commands, by name, which Checked runs.
static BUILTINS: OnceLock<HashMap<String, Registration<Extensions>>> = OnceLock::new();

// A built-in command, but for Ctrl-C: it does not start in a text that Ctrl-C
// has stopped. run_text and Spawner look for Ctrl-C before each poll of brush.
// A process that ends just after that look is reaped in the same poll, and
// brush went on to the next command, which ran (M1 in #24). Nor does brush go on
// after a built-in command that Ctrl-C ended: an assignment or a redirection
// that comes next is no command, and nothing else would stop it.
// An error of the syntax in eval or a sourced file ends a shell of brush that is
// not interactive; here, as in bash, only that command ends, with 2.
// DECLARES is for export and the like, whose arguments brush expands as
// assignments.
struct Checked<const DECLARES: bool>(Vec<CommandArg>);

impl<const DECLARES: bool> ParseArgs for Checked<DECLARES> {
  const DECLARATION_ROLE: DeclarationRole = if DECLARES { DeclarationRole::Utility } else { DeclarationRole::None };

  fn content(name: &str, content_type: ContentType, options: &ContentOptions) -> std::result::Result<String, brush_core::Error> {
    BUILTINS.get().and_then(|b| b.get(name)).map_or_else(|| Ok(String::new()), |b| b.content(name, content_type, options))
  }

  fn parse(invocation: Invocation<'_>) -> std::result::Result<Self, UsageError> {
    let mut args = vec![CommandArg::from(invocation.name())];
    args.extend(invocation.into_args());
    Ok(Self(args))
  }
}

impl<const DECLARES: bool> Builtin<Extensions> for Checked<DECLARES> {
  type Error = InnerError;

  async fn execute(self, context: ExecutionContext<'_, Extensions>) -> std::result::Result<ExecutionResult, Self::Error> {
    end_substitution();
    if text_is_over() {
      return never().await;
    }
    let name = self.0.first().map(ToString::to_string).unwrap_or_default();
    let Some(builtin) = BUILTINS.get().and_then(|b| b.get(&name)) else {
      return Ok(ExecutionResult::success());
    };
    // It may wait for what a text before has started, which counts as if this one
    // had: Ctrl-C ends it, and nothing after it runs.
    if name == "wait" && own_text() != 0 {
      STARTED.store(true, Ordering::SeqCst);
    }
    // An exit after an error of the syntax is an exit.
    SYNTAX_ERROR.set(false);
    let result = builtin.execute(context, self.0).await.map_err(InnerError);
    // One that waited (read, mapfile, wait) may have ended by Ctrl-C.
    end_substitution();
    if text_is_over() {
      return never().await;
    }
    let mut result = result?;
    if matches!(name.as_str(), "eval" | "source" | ".") && result.is_exit() && SYNTAX_ERROR.take() {
      result.next_control_flow = brush_core::ExecutionControlFlow::Normal;
    }
    Ok(result)
  }
}

// Puts Checked in the place of every built-in command, also of Exit and Read.
fn watch_builtins(shell: &mut Shell) {
  let all: HashMap<_, _> = shell.builtins().iter().map(|(n, b)| (n.to_string(), b.clone())).collect();
  if BUILTINS.set(all).is_err() {
    return;
  }
  for (name, builtin) in BUILTINS.get().into_iter().flatten() {
    let mut ours = match builtin.declaration_role() {
      DeclarationRole::Utility => Registration::of::<Checked<true>>(),
      _ => Registration::of::<Checked<false>>(),
    };
    if builtin.is_special() {
      ours = ours.special();
    }
    ours.set_enabled(builtin.is_enabled());
    shell.builtins_mut().register(name, ours);
  }
}

// The read of brush, which Read runs.
#[cfg(unix)]
static BRUSH_READ: OnceLock<Registration<Extensions>> = OnceLock::new();

// The built-in read: that of brush, but for Ctrl-C at a terminal. brush makes
// the terminal give Ctrl-C as a character then, not as SIGINT, and its read
// only fails with 1: the rest of the line ran, and a loop with read could not
// be stopped. Here, the terminal is read through Keys, which sees that
// character; the process group then gets SIGINT, as the terminal sends it
// while another command runs, and the text ends.
#[cfg(unix)]
struct Read(Vec<CommandArg>);

#[cfg(unix)]
impl ParseArgs for Read {
  fn content(name: &str, content_type: ContentType, options: &ContentOptions) -> std::result::Result<String, brush_core::Error> {
    BRUSH_READ.get().map_or_else(|| Ok(String::new()), |r| r.content(name, content_type, options))
  }

  fn parse(invocation: Invocation<'_>) -> std::result::Result<Self, UsageError> {
    let mut args = vec![CommandArg::from(invocation.name())];
    args.extend(invocation.into_args());
    Ok(Self(args))
  }
}

#[cfg(unix)]
impl Builtin<Extensions> for Read {
  type Error = InnerError;

  async fn execute(self, mut context: ExecutionContext<'_, Extensions>) -> std::result::Result<ExecutionResult, Self::Error> {
    let Some(read) = BRUSH_READ.get() else {
      return Ok(ExecutionResult::success());
    };
    let (fd, prompt) = read_options(&self.0);
    let pressed = Arc::new(AtomicBool::new(false));
    if let Some(file) = context.try_fd(fd).filter(|f| f.is_terminal()) {
      let prompt = prompt.zip(context.try_fd(2));
      let keys = Keys { file, pressed: pressed.clone(), prompt: Arc::new(Mutex::new(prompt)) };
      context.params.set_fd(fd, brush_core::openfiles::OpenFile::Stream(Box::new(keys)));
    }
    let result = read.execute(context, self.0).await.map_err(InnerError)?;
    if !pressed.load(Ordering::SeqCst) {
      return Ok(result);
    }
    // Now, as brush has put the terminal back: SIGINT may end the process.
    if !INTERRUPTED.swap(true, Ordering::SeqCst) {
      // SAFETY: kill has no conditions.
      unsafe {
        libc::kill(0, libc::SIGINT);
      }
    }
    // run_text looks at INTERRUPTED when this waits, and drops the text. In a
    // thread of its own (a pipeline), only this subshell ends, by exit; then
    // run_text wakes.
    tokio::task::yield_now().await;
    let mut result = ExecutionResult::new(130);
    result.next_control_flow = brush_core::ExecutionControlFlow::ExitShell;
    Ok(result)
  }
}

// The file descriptor (-u) and the prompt (-p) of the arguments of read, the
// first of which is its name.
#[cfg(unix)]
fn read_options(args: &[CommandArg]) -> (brush_core::ShellFd, Option<String>) {
  let (mut fd, mut prompt) = (0, None);
  let mut args = args.iter().skip(1).map(ToString::to_string);
  while let Some(arg) = args.next() {
    let Some(letters) = arg.strip_prefix('-').filter(|l| !l.is_empty()) else {
      continue; // brush takes options after the names too
    };
    if letters == "-" {
      break;
    }
    for (i, c) in letters.char_indices() {
      if !"adinNptu".contains(c) {
        continue;
      }
      // The value is the rest of the argument, or the next one.
      let rest = &letters[i + 1..];
      let value = if rest.is_empty() { args.next().unwrap_or_default() } else { rest.to_string() };
      match c {
        'p' => prompt = Some(value),
        'u' => fd = value.parse().unwrap_or(0),
        _ => {}
      }
      break;
    }
  }
  (fd, prompt)
}

// A terminal that read reads: pressed is set when Ctrl-C is read. brush shows
// the prompt of -p only when it sees a terminal, which a Stream is not: it is
// shown (on the file next to it) when brush first asks for the descriptor, to
// set the terminal, which is after it has checked the arguments.
#[cfg(unix)]
struct Keys {
  file: brush_core::openfiles::OpenFile,
  pressed: Arc<AtomicBool>,
  prompt: Arc<Mutex<Option<(String, brush_core::openfiles::OpenFile)>>>,
}

#[cfg(unix)]
impl std::io::Read for Keys {
  fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
    // SIGINT came before brush changed the terminal: as if read here.
    if INTERRUPTED.load(Ordering::SeqCst) && !buf.is_empty() {
      buf[0] = 3;
      self.pressed.store(true, Ordering::SeqCst);
      return Ok(1);
    }
    let n = self.file.read(buf)?;
    if buf[..n].contains(&3) {
      self.pressed.store(true, Ordering::SeqCst);
    }
    Ok(n)
  }
}

#[cfg(unix)]
impl std::io::Write for Keys {
  fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
    self.file.write(buf)
  }

  fn flush(&mut self) -> std::io::Result<()> {
    self.file.flush()
  }
}

#[cfg(unix)]
impl brush_core::openfiles::Stream for Keys {
  fn clone_box(&self) -> Box<dyn brush_core::openfiles::Stream> {
    Box::new(Self { file: self.file.clone(), pressed: self.pressed.clone(), prompt: self.prompt.clone() })
  }

  fn try_clone_to_owned(&self) -> std::result::Result<std::os::fd::OwnedFd, brush_core::Error> {
    Ok(self.file.try_borrow_as_fd()?.try_clone_to_owned()?)
  }

  fn try_borrow_as_fd(&self) -> std::result::Result<std::os::fd::BorrowedFd<'_>, brush_core::Error> {
    use std::io::Write;
    if let Some((prompt, mut stderr)) = self.prompt.lock().unwrap().take() {
      let _ = write!(stderr, "{prompt}").and_then(|()| stderr.flush());
    }
    self.file.try_borrow_as_fd()
  }
}

// Puts Read in the place of the read of brush.
#[cfg(unix)]
fn watch_read(shell: &mut Shell) {
  let Some(read) = shell.builtins().get("read").cloned() else {
    return;
  };
  if BRUSH_READ.set(read).is_ok() {
    shell.builtins_mut().register("read", Registration::of::<Read>());
  }
}

// The stack of a thread that runs a shell. brush takes some 13 KB for each call of
// a function in a function, and more for eval: with the 2 MiB that a thread has
// by default, 170 calls ended the process. The system gives the memory only as it is used.
const STACK: usize = 64 << 20;

// The most threads of Spawner at once: with the 512 of tokio, that many commands
// in the background would keep $(...) from starting.
const THREADS: usize = 1 << 15;

// The runtime of what runs next to the shell (Spawner::spawn), made when it is
// first needed. Its worker hears of the ends of its processes also while a
// built-in command holds the thread of the shell. The shell keeps a runtime
// with no worker: a worker would hear of the end of a command between the look
// for Ctrl-C and the poll of brush, and the rest of the line would run more often.
fn beside() -> &'static tokio::runtime::Runtime {
  static BESIDE: OnceLock<tokio::runtime::Runtime> = OnceLock::new();
  BESIDE.get_or_init(|| {
    tokio::runtime::Builder::new_multi_thread()
      .worker_threads(1)
      .thread_stack_size(STACK)
      .max_blocking_threads(THREADS)
      .enable_all()
      .build()
      .expect("shljs-brush: a tokio runtime")
  })
}

// The thread of the shell, started by the first call.
fn jobs() -> &'static Mutex<tokio::sync::mpsc::UnboundedSender<Msg>> {
  JOBS.get_or_init(|| {
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<Msg>();
    std::thread::Builder::new()
      .name("shljs-brush".into())
      .stack_size(STACK)
      .spawn(move || {
        let rt = tokio::runtime::Builder::new_current_thread()
          .thread_stack_size(STACK)
          .max_blocking_threads(THREADS)
          .enable_all()
          .build()
          .expect("shljs-brush: a tokio runtime");
        rt.block_on(async move {
          // tokio adds its handler of the console when brush first waits
          // for Ctrl-C, and the handler last added runs first: added here,
          // before that of a run (sigint::catch), it runs after it.
          #[cfg(windows)]
          let _ = tokio::signal::windows::ctrl_c();
          let built = brush_core::Shell::builder_with_extensions::<Extensions>()
            .default_builtins(BuiltinSet::BashMode)
            .kill_external_commands_on_drop(true)
            .build()
            .await;
          let mut shell = match built {
            Ok(s) => s,
            Err(e) => {
              let message = format!("brushroom: the shell could not start: {e}");
              while let Some(msg) = rx.recv().await {
                match msg {
                  Msg::Run(job) => job.done.reject(Error::from_reason(message.clone())),
                  Msg::Var(_, _, reply) => {
                    let _ = reply.send(Err(message.clone()));
                  }
                  Msg::Names(reply) | Msg::Exported(reply) => {
                    let _ = reply.send(Vec::new());
                  }
                }
              }
              return;
            }
          };
          watch_exit(&mut shell);
          #[cfg(unix)]
          watch_read(&mut shell);
          watch_builtins(&mut shell);
          if let Some(stdin) = unbuffered_stdin() {
            shell.open_files_mut().set_fd(0, stdin);
          }
          // The variables that brush exports of its own, not from the
          // environment of the process (HOME on Windows, SHLVL): they stay
          // (S9's review of shima3/shljs#251).
          let inherited: HashSet<String> = std::env::vars_os().map(|(k, _)| key(&k.to_string_lossy())).collect();
          let own: HashSet<String> = shell
            .env()
            .iter_exported()
            .map(|(k, _)| key(k))
            .filter(|k| !inherited.contains(k) && k != "PWD" && k != "OLDPWD")
            .collect();
          while let Some(msg) = rx.recv().await {
            match msg {
              Msg::Run(job) => {
                let r = run_job(&mut shell, &own, job.text, job.cwd, job.env, job.extra, job.files, job.connect, job.stop).await;
                match r {
                  Ok(status) => job.done.resolve(Box::new(move |_| Ok(status))),
                  Err(message) => job.done.reject(Error::from_reason(message)),
                }
              }
              Msg::Var(name, op, reply) => {
                let _ = reply.send(var_op(&mut shell, &name, op));
              }
              Msg::Names(reply) => {
                let _ = reply.send(shell_names(&shell));
              }
              Msg::Exported(reply) => {
                let _ = reply.send(shell.env().iter_exported().map(|(k, _)| k.clone()).collect());
              }
            }
          }
        });
      })
      .expect("shljs-brush: a thread");
    Mutex::new(tx)
  })
}

// The standard input as a file. brush reads it through std::io::Stdin, whose
// buffer takes up to 8 KiB at once: after read, the rest was lost for the
// commands that brush runs (read v; cat). It is set once, in the shell, not
// for each text, as exec <file must be able to replace it. None leaves
// that of brush: on Windows, a console, which std::io::Stdin reads as
// Unicode, and no standard input at all.
fn unbuffered_stdin() -> Option<brush_core::openfiles::OpenFile> {
  let stdin = std::io::stdin();
  #[cfg(unix)]
  let own = std::os::fd::AsFd::as_fd(&stdin).try_clone_to_owned();
  #[cfg(windows)]
  let own = {
    use std::io::IsTerminal;
    use std::os::windows::io::{AsHandle, AsRawHandle};
    if stdin.is_terminal() || stdin.as_raw_handle().is_null() {
      return None;
    }
    stdin.as_handle().try_clone_to_owned()
  };
  Some(std::fs::File::from(own.ok()?).into())
}

// A value of brush as JavaScript gets it; None for a variable that is
// declared but not set.
fn to_js(shell: &Shell, value: &ShellValue) -> Option<BrushValue> {
  let pairs = |keys: Vec<String>, values: Vec<String>, kind: &str| BrushValue {
    kind: kind.into(),
    value: None,
    keys: Some(keys),
    values: Some(values),
  };
  match value {
    ShellValue::Unset(_) => None,
    ShellValue::String(s) => Some(BrushValue { kind: "string".into(), value: Some(s.clone()), keys: None, values: None }),
    ShellValue::IndexedArray(m) => Some(pairs(m.keys().map(|k| k.to_string()).collect(), m.values().cloned().collect(), "indexed")),
    ShellValue::AssociativeArray(m) => Some(pairs(m.keys().cloned().collect(), m.values().cloned().collect(), "assoc")),
    ShellValue::Dynamic { getter, .. } => match getter(shell) {
      ShellValue::Dynamic { .. } => None,
      v => to_js(shell, &v),
    },
  }
}

// Reads, writes or unsets the global variable name (brush.NAME): an
// exported variable (an environment variable: ShlJS sets them at each run,
// but for brush's own, such as HOME on Windows) and a readonly one are not
// written or unset.
fn var_op(shell: &mut Shell, name: &str, op: VarOp) -> std::result::Result<Option<BrushValue>, String> {
  if let VarOp::Get = op {
    return Ok(shell.env_var(name).and_then(|v| to_js(shell, v.value())));
  }
  if let VarOp::Cwd = op {
    let dir = shell.working_dir().to_string_lossy().into_owned();
    return Ok(Some(BrushValue { kind: "string".into(), value: Some(dir), keys: None, values: None }));
  }
  if let Some(var) = shell.env_var(name) {
    if var.is_readonly() {
      return Err(format!("{name} is readonly in the shell"));
    }
    if var.is_exported() {
      return Err(format!("{name} is an environment variable of the shell: write env.{name}"));
    }
  }
  match op {
    VarOp::Get | VarOp::Cwd => unreachable!(),
    VarOp::Unset => {
      shell.env_mut().unset(name).map_err(|e| e.to_string())?;
    }
    VarOp::Set(v) => {
      let keys = v.keys.unwrap_or_default();
      let values = v.values.unwrap_or_default();
      let value = match v.kind.as_str() {
        "string" => ShellValue::String(v.value.unwrap_or_default()),
        "indexed" => {
          let mut m = BTreeMap::new();
          for (k, x) in keys.into_iter().zip(values) {
            let i: u64 = k.parse().map_err(|_| format!("{k} is not an index"))?;
            m.insert(i, x);
          }
          ShellValue::IndexedArray(m)
        }
        "assoc" => ShellValue::AssociativeArray(keys.into_iter().zip(values).collect()),
        k => return Err(format!("{k} is not a kind of value")),
      };
      shell.set_env_global(name, ShellVariable::new(value)).map_err(|e| e.to_string())?;
    }
  }
  Ok(None)
}

// Sends a VarOp to the thread of the shell and waits for its answer.
fn var(name: String, op: VarOp) -> Result<Option<BrushValue>> {
  let (reply, answer) = std::sync::mpsc::channel();
  let tx = jobs().lock().map_err(|_| Error::from_reason("the shell is gone"))?;
  tx.send(Msg::Var(name, op, reply)).map_err(|_| Error::from_reason("the shell is gone"))?;
  drop(tx);
  match answer.recv() {
    Ok(Ok(v)) => Ok(v),
    Ok(Err(message)) => Err(Error::from_reason(message)),
    Err(_) => Err(Error::from_reason("the shell is gone")),
  }
}

/// Reads the variable name of the shell: undefined when it is not set.
#[napi]
pub fn get(name: String) -> Result<Option<BrushValue>> {
  var(name, VarOp::Get)
}

/// Writes the global variable name of the shell.
#[napi]
pub fn set(name: String, value: BrushValue) -> Result<()> {
  var(name, VarOp::Set(value)).map(|_| ())
}

/// The working directory of the shell, which cd in a text changes: not PWD,
/// which ShlJS sets from its environment at each run (on Windows, Git Bash
/// gives one of its own, S9's review of shima3/shljs#268).
#[napi]
pub fn cwd() -> Result<String> {
  Ok(var(String::new(), VarOp::Cwd)?.and_then(|v| v.value).unwrap_or_default())
}

/// Unsets the variable name of the shell.
#[napi]
pub fn unset(name: String) -> Result<()> {
  var(name, VarOp::Unset).map(|_| ())
}

// The aliases, functions, enabled built-ins and reserved words of the shell.
fn shell_names(shell: &Shell) -> Vec<String> {
  let mut names: Vec<String> = RESERVED.iter().map(|w| w.to_string()).collect();
  names.extend(shell.aliases().keys().cloned());
  names.extend(shell.funcs().iter().map(|(name, _)| name.clone()));
  names.extend(shell.builtins().iter().filter(|(_, b)| b.is_enabled()).map(|(name, _)| name.to_string()));
  names
}

/// The names of commands that the shell has of its own, for Tab in
/// shljs --brush (PLAN 5.54, 12). It waits for the text that runs.
#[napi]
pub fn names() -> Result<Vec<String>> {
  list(Msg::Names)
}

/// The names of the exported variables of the shell, which export and unset
/// in a text change. It waits for the text that runs.
#[napi]
pub fn exported() -> Result<Vec<String>> {
  list(Msg::Exported)
}

/// Whether the last text called exit, not in a subshell: its status has 256
/// added then, but also after an error that ends a shell which is not
/// interactive.
#[napi]
pub fn exited() -> bool {
  EXITED.load(Ordering::SeqCst)
}

/// Makes the standard input blocking or not, and gives whether it was.
/// Node.js makes a terminal non-blocking, for itself and for the commands
/// that share it, whose reads then fail (EAGAIN). On Windows, it does
/// nothing and gives true.
#[napi]
pub fn stdin_blocking(blocking: bool) -> bool {
  #[cfg(unix)]
  unsafe {
    let flags = libc::fcntl(0, libc::F_GETFL);
    if flags == -1 {
      return true;
    }
    let new = if blocking { flags & !libc::O_NONBLOCK } else { flags | libc::O_NONBLOCK };
    if new != flags {
      libc::fcntl(0, libc::F_SETFL, new);
    }
    flags & libc::O_NONBLOCK == 0
  }
  #[cfg(not(unix))]
  {
    let _ = blocking;
    true
  }
}

// Asks the thread of the shell for a list of names.
fn list(msg: fn(std::sync::mpsc::Sender<Vec<String>>) -> Msg) -> Result<Vec<String>> {
  let (reply, answer) = std::sync::mpsc::channel();
  let tx = jobs().lock().map_err(|_| Error::from_reason("the shell is gone"))?;
  tx.send(msg(reply)).map_err(|_| Error::from_reason("the shell is gone"))?;
  drop(tx);
  answer.recv().map_err(|_| Error::from_reason("the shell is gone"))
}

// A name of an environment variable as it is compared: on Windows, the
// names are the same in any case.
fn key(name: &str) -> String {
  if cfg!(windows) {
    name.to_uppercase()
  } else {
    name.to_string()
  }
}

// The environment of ShlJS (process.env) in the shell: the exported
// variables are set to it, and those not in it are unset, but for those
// that brush exports of its own (own).
fn set_env(shell: &mut Shell, own: &HashSet<String>, env: &[(String, String)]) -> std::result::Result<(), String> {
  let names: HashSet<String> = env.iter().map(|(k, _)| key(k)).collect();
  let gone: Vec<String> = shell
    .env()
    .iter_exported()
    .map(|(k, _)| k.clone())
    .filter(|k| !names.contains(&key(k)) && !own.contains(&key(k)))
    .collect();
  for k in gone {
    let _ = shell.env_mut().unset(&k);
  }
  for (k, v) in env {
    let same = match shell.env_var(k) {
      Some(var) => var.is_exported() && matches!(var.value(), ShellValue::String(s) if s == v),
      None => false,
    };
    if same {
      continue;
    }
    let mut var = ShellVariable::new(v.as_str());
    var.export();
    // A readonly variable of the shell (as SHELLOPTS) keeps its value.
    let _ = shell.set_env_global(k, var);
  }
  Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn run_job(
  shell: &mut Shell,
  own: &HashSet<String>,
  text: String,
  cwd: String,
  env: Vec<(String, String)>,
  extra: Vec<(String, String)>,
  files: [Option<brush_core::openfiles::OpenFile>; 3],
  connect: Vec<Waiting>,
  stop: Arc<Stop>,
) -> std::result::Result<i32, String> {
  EXITED.store(false, Ordering::SeqCst);
  // Stopped before it began (its BrushRun): the pipes are closed.
  if stop.stopped.load(Ordering::SeqCst) {
    return Ok(-1);
  }
  // The named pipes (Windows): ShlJS connects to them when start returns.
  // files, which own them, live till the end of run_text.
  // Ctrl-C and stop() during the wait end it (Stop::stop).
  // The number comes first: a thread of the text before, and `interrupt`,
  // then see that this is another text.
  let number = TEXT.fetch_add(1, Ordering::SeqCst) + 1;
  INTERRUPTED.store(false, Ordering::SeqCst);
  // A child of the text before may not be reaped yet: it is told of here.
  LAST_CHILD.store(0, Ordering::SeqCst);
  STARTED.store(false, Ordering::SeqCst);
  sigint::child_ended_by_it();
  // Only the text just before can have a SIGINT that is still to be heard of.
  if SIGINT_TEXT.load(Ordering::SeqCst) + 1 != number {
    SIGINT_TEXT.store(0, Ordering::SeqCst);
  }
  *RUNNING.lock().unwrap() = Some(stop.clone());
  for w in &connect {
    if let Err(e) = pipes::wait(w) {
      *RUNNING.lock().unwrap() = None;
      return Err(e);
    }
  }
  if stop.stopped.load(Ordering::SeqCst) || INTERRUPTED.load(Ordering::SeqCst) {
    *RUNNING.lock().unwrap() = None;
    return Ok(-1);
  }
  let r = run_text(shell, own, &text, &cwd, &env, &extra, files, stop).await;
  // NAME=value before brushroom is for this text only.
  if !extra.is_empty() {
    set_env(shell, own, &env)?;
  }
  r
}

#[allow(clippy::too_many_arguments)]
async fn run_text(
  shell: &mut Shell,
  own: &HashSet<String>,
  text: &str,
  cwd: &str,
  env: &[(String, String)],
  extra: &[(String, String)],
  files: [Option<brush_core::openfiles::OpenFile>; 3],
  stop: Arc<Stop>,
) -> std::result::Result<i32, String> {
  let mut all: Vec<(String, String)> = env.iter().filter(|(k, _)| !extra.iter().any(|(e, _)| key(e) == key(k))).cloned().collect();
  all.extend(extra.iter().cloned());
  set_env(shell, own, &all)?;
  if shell.working_dir() != std::path::Path::new(cwd) {
    shell
      .set_working_dir(cwd)
      .map_err(|e| format!("brushroom: cd {cwd}: {e}"))?;
  }
  // PWD and OLDPWD as ShlJS has them (cd sets them, PLAN 5.21); without
  // them, PWD is the working directory and OLDPWD is unset, also after a cd
  // in the text before (S9's review of shima3/shljs#251).
  for k in ["PWD", "OLDPWD"] {
    match env.iter().find(|(n, _)| key(n) == k) {
      Some((_, v)) => {
        let mut var = ShellVariable::new(v.as_str());
        var.export();
        let _ = shell.set_env_global(k, var);
      }
      None if k == "PWD" => {
        let mut var = ShellVariable::new(cwd);
        var.export();
        let _ = shell.set_env_global(k, var);
      }
      None => {
        let _ = shell.env_mut().unset(k);
      }
    }
  }
  // exec without a command leaves all the files of the text in the shell,
  // also the pipes of >$ and 2>$, whose readers would then see no end: the
  // files of the shell are put back after the text (shima3/shljs#270).
  let kept = shell.open_files().clone();
  let saved = sigint::catch();
  let mut params = shell.default_exec_params();
  for (fd, file) in files.into_iter().enumerate() {
    if let Some(file) = file {
      params.set_fd(fd as brush_core::ShellFd, file);
    }
  }
  *RUNNING.lock().unwrap() = Some(stop.clone());
  // Ctrl-C drops the run, as bash leaves the rest of a script after a
  // command that SIGINT ended; brush leaves the functions and scopes it
  // entered when its future is dropped. brush itself would go on to the
  // next command at once, when the child ends; this is looked at first
  // whenever the run wakes.
  let mut notified = Box::pin(stop.notify.notified());
  let interrupted = std::future::poll_fn(|cx| {
    // Only a call to look again: a thread of the text before may send it.
    while notified.as_mut().poll(cx).is_ready() {
      notified.set(stop.notify.notified());
    }
    if stop.stopped.load(Ordering::SeqCst) || ctrl_c() {
      Poll::Ready(())
    } else {
      Poll::Pending
    }
  });
  let source = SourceInfo::default();
  let result = tokio::select! {
    biased;
    _ = interrupted => None,
    r = OWN_TEXT.scope((TEXT.load(Ordering::SeqCst), true), shell.run_string(text, &source, &params)) => Some(r),
  };
  *RUNNING.lock().unwrap() = None;
  // brush waits for SIGINT while a child runs (tokio's ctrl_c), whose
  // handler does not chain to the default action: without this, Ctrl-C
  // would no longer end ShlJS after the first brushroom.
  sigint::restore(saved);
  // The pipes of the text are closed here (params), before its status is
  // given.
  drop(params);
  *shell.open_files_mut() = kept;
  let result = if INTERRUPTED.load(Ordering::SeqCst) || stop.stopped.load(Ordering::SeqCst) { None } else { result };
  match result {
    None => {
      // $? as bash has it after SIGINT: 128 and the number of the signal.
      shell.set_last_exit_status(130);
      Ok(-1)
    }
    // exit (not in a subshell) ends the shell: 256 is added, for the
    // interactive mode of brush (shljs --brush, PLAN 5.54), which ends then.
    Some(Ok(r)) => Ok(i32::from(u8::from(r.exit_code)) + if r.is_exit() { 256 } else { 0 }),
    Some(Err(e)) => Err(format!("brushroom: {e}")),
  }
}

// While a text runs, SIGINT sets INTERRUPTED and goes on to the handler
// that was there (that of Node.js, as ShlJS listens to SIGINT then). After
// it, the handler that was there is put back: brush waits for SIGINT with
// tokio, whose handler does not go on to the default action, and Ctrl-C
// would no longer end ShlJS.
#[cfg(unix)]
mod sigint {
  use std::sync::atomic::Ordering;

  pub struct Saved(libc::sigaction);
  static mut PREV: Option<libc::sigaction> = None;
  // The process that catches SIGINT.
  static mut PID: libc::pid_t = 0;

  extern "C" fn handler(sig: libc::c_int, info: *mut libc::siginfo_t, data: *mut libc::c_void) {
    // A child has this handler too until it runs its program. It ends, as the
    // program would: the handler of Node.js would write to the pipe that it
    // shares with this process, which would hear of one SIGINT twice.
    // SAFETY: these functions may be called in a handler; PID is written only
    // while this one is not installed.
    unsafe {
      // On macOS, getpid sometimes still gives the ID of the parent just after
      // fork, so the parent of the child is looked at too.
      let own = *std::ptr::addr_of!(PID);
      if libc::getpid() != own || libc::getppid() == own {
        libc::signal(libc::SIGINT, libc::SIG_DFL);
        libc::raise(libc::SIGINT);
        return;
      }
    }
    super::INTERRUPTED.store(true, Ordering::SeqCst);
    super::SIGINT_TEXT.store(super::TEXT.load(Ordering::SeqCst), Ordering::SeqCst);
    // SAFETY: PREV is written only while this handler is not installed.
    let prev = unsafe { *std::ptr::addr_of!(PREV) };
    if let Some(prev) = prev {
      let f = prev.sa_sigaction;
      if f == libc::SIG_DFL || f == libc::SIG_IGN {
        return;
      }
      // A handler that is to run once (SA_RESETHAND, as the one with which
      // Node.js ends on SIGINT when nothing listens to it): the default
      // action comes back first, as the system would do, so that its raise
      // ends the process instead of coming back here (shima3/shljs#264).
      if prev.sa_flags & libc::SA_RESETHAND != 0 {
        unsafe {
          let mut dfl: libc::sigaction = std::mem::zeroed();
          dfl.sa_sigaction = libc::SIG_DFL;
          libc::sigaction(libc::SIGINT, &dfl, std::ptr::null_mut());
        }
      }
      unsafe {
        if prev.sa_flags & libc::SA_SIGINFO != 0 {
          let f: extern "C" fn(libc::c_int, *mut libc::siginfo_t, *mut libc::c_void) = std::mem::transmute(f);
          f(sig, info, data);
        } else {
          let f: extern "C" fn(libc::c_int) = std::mem::transmute(f);
          f(sig);
        }
      }
    }
  }

  pub fn catch() -> Option<Saved> {
    unsafe {
      let mut old: libc::sigaction = std::mem::zeroed();
      if libc::sigaction(libc::SIGINT, std::ptr::null(), &mut old) != 0 {
        return None;
      }
      *std::ptr::addr_of_mut!(PREV) = Some(old);
      *std::ptr::addr_of_mut!(PID) = libc::getpid();
      let mut new: libc::sigaction = std::mem::zeroed();
      new.sa_sigaction = handler as *const () as usize;
      new.sa_flags = libc::SA_SIGINFO | libc::SA_RESTART;
      libc::sigemptyset(&mut new.sa_mask);
      libc::sigaction(libc::SIGINT, &new, std::ptr::null_mut());
      Some(Saved(old))
    }
  }

  pub fn restore(saved: Option<Saved>) {
    if let Some(Saved(old)) = saved {
      unsafe {
        libc::sigaction(libc::SIGINT, &old, std::ptr::null_mut());
      }
    }
  }

  // The child that child_ended_by_it told of last.
  static TOLD: std::sync::atomic::AtomicI32 = std::sync::atomic::AtomicI32::new(0);

  // The child of the process that has ended by SIGINT and is not reaped yet,
  // and whether it is told of for the first time. It is looked at without
  // reaping it (WNOWAIT), so brush still gets its status.
  pub fn child_ended_by_it() -> Option<(libc::pid_t, bool)> {
    unsafe {
      let mut info: libc::siginfo_t = std::mem::zeroed();
      if libc::waitid(libc::P_ALL, 0, &mut info, libc::WEXITED | libc::WNOHANG | libc::WNOWAIT) != 0 {
        return None;
      }
      let pid = info.si_pid();
      let by_it = (info.si_code == libc::CLD_KILLED || info.si_code == libc::CLD_DUMPED) && info.si_status() == libc::SIGINT;
      (pid != 0 && by_it).then(|| (pid, TOLD.swap(pid, Ordering::SeqCst) != pid))
    }
  }
}

// On Windows, Ctrl-C is CTRL_C_EVENT to every process of the console, and
// the handlers of the console run from the one added last, until one
// returns TRUE. tokio's, which brush has while it waits for a child, returns
// TRUE, so that Node.js (and its SIGINT) may not hear of it: the shell
// thread adds tokio's first, and while a text runs, this handler, added
// after it, sets INTERRUPTED and returns FALSE. It runs in a thread that the
// system starts, before the child ends and brush goes on to the next command
// (S9 in shima3/shljs#253).
#[cfg(windows)]
mod sigint {
  use std::sync::atomic::Ordering;

  type Handler = unsafe extern "system" fn(u32) -> i32;

  #[link(name = "kernel32")]
  extern "system" {
    fn SetConsoleCtrlHandler(handler: Option<Handler>, add: i32) -> i32;
  }

  const CTRL_C_EVENT: u32 = 0;
  const CTRL_BREAK_EVENT: u32 = 1;

  pub struct Saved;

  unsafe extern "system" fn handler(event: u32) -> i32 {
    if event == CTRL_C_EVENT || event == CTRL_BREAK_EVENT {
      super::INTERRUPTED.store(true, Ordering::SeqCst);
      super::SIGINT_TEXT.store(super::TEXT.load(Ordering::SeqCst), Ordering::SeqCst);
      // run_text may wait for something that Ctrl-C does not end, as a program
      // in the background that is still starting. This thread may wait for the
      // lock, unlike a handler of Unix.
      if let Ok(running) = super::RUNNING.lock() {
        if let Some(stop) = running.as_ref() {
          stop.notify.notify_one();
        }
      }
    }
    0
  }

  pub fn catch() -> Option<Saved> {
    // SAFETY: handler is a function of the right type that lives as long as
    // the process.
    if unsafe { SetConsoleCtrlHandler(Some(handler), 1) } != 0 {
      Some(Saved)
    } else {
      None
    }
  }

  pub fn restore(saved: Option<Saved>) {
    if saved.is_some() {
      // SAFETY: as in catch.
      unsafe {
        SetConsoleCtrlHandler(Some(handler), 0);
      }
    }
  }

  // The handler runs before the child ends (above).
  pub fn child_ended_by_it() -> Option<(i32, bool)> {
    None
  }
}

#[cfg(not(any(unix, windows)))]
mod sigint {
  pub struct Saved;
  pub fn catch() -> Option<Saved> {
    None
  }
  pub fn restore(_: Option<Saved>) {}
  pub fn child_ended_by_it() -> Option<(i32, bool)> {
    None
  }
}

/// A text of shljs --brush without its forms `<$ x`, `>$ x` and `2>$ x`.
#[napi(object)]
pub struct BrushForms {
  /// The bash text, without the forms.
  pub text: String,
  /// The forms, and a `&` after them, as one writes them after
  /// `$ brushroom cmd` in a script; empty when there are none.
  pub forms: String,
  /// Whether a form stands where none can: then nothing is to run.
  pub wrong: bool,
}

/// Takes the forms `<$ x`, `>$ x` and `2>$ x` off the end of the last
/// command of a text of shljs --brush (PLAN 5.54, 11). The tokenizer of brush
/// passes over quotes, comments, `$(...)` and the bodies of here-documents
/// (S9 in shima3/shljs#269).
#[napi]
pub fn split_forms(text: String) -> BrushForms {
  use brush_parser::Token;
  let none = |text| BrushForms { text, forms: String::new(), wrong: false };
  // What brush cannot read, brush tells.
  let Ok(tokens) = brush_parser::tokenize_str(&text) else {
    return none(text);
  };
  let span = |t: &Token| (t.location().start.byte_offset, t.location().end.byte_offset);
  let is_op = |t: &Token, s: &str| matches!(t, Token::Operator(o, _) if o == s);
  // After `<<` come its word, the body and the word that ends it, in this
  // order, though the body stands after the line: the body and the end are
  // no part of the line.
  let mut line: Vec<&Token> = Vec::new();
  let mut i = 0;
  while i < tokens.len() {
    line.push(&tokens[i]);
    if is_op(&tokens[i], "<<") || is_op(&tokens[i], "<<-") {
      line.extend(tokens.get(i + 1));
      i += 3;
    }
    i += 1;
  }
  let mut forms = String::new();
  let mut cut: Option<(usize, usize)> = None;
  let mut wrong = false;
  let mut bg = false;
  let mut i = 0;
  while i < line.len() {
    let t = line[i];
    // The 2 of `2>$ x` is a word of its own, right before the `>`.
    let number = match (t, line.get(i + 1)) {
      (Token::Word(w, _), Some(next)) if w.bytes().all(|b| b.is_ascii_digit()) && span(t).1 == span(next).0 => Some(w.as_str()),
      _ => None,
    };
    let at = if number.is_some() { i + 1 } else { i };
    let op = line[at];
    let dollar = line.get(at + 1).filter(|d| matches!(d, Token::Word(w, _) if w == "$") && span(op).1 == span(d).0);
    if (is_op(op, "<") || is_op(op, ">")) && dollar.is_some() {
      let name = match line.get(at + 2) {
        Some(Token::Word(w, _)) if is_name(w) => w,
        _ => {
          wrong = true;
          break;
        }
      };
      let sign = match (number, op.to_str()) {
        (None, o) => o.to_string(),
        (Some("2"), ">") => "2>".to_string(),
        _ => {
          wrong = true;
          break;
        }
      };
      // Nothing before it: there is no command. After a `&`: too late.
      if i == 0 || bg {
        wrong = true;
        break;
      }
      forms.push_str(&format!(" {sign}$ {name}"));
      cut = Some((cut.map_or(span(t).0, |c| c.0), span(line[at + 2]).1));
      i = at + 3;
      continue;
    }
    if let Some(c) = cut {
      if is_op(t, "&") && !bg {
        bg = true;
        forms.push_str(" &");
        cut = Some((c.0, span(t).1));
      } else if !is_op(t, "\n") {
        wrong = true;
        break;
      }
    }
    i += 1;
  }
  match cut {
    Some((from, to)) if !wrong => BrushForms { text: format!("{}{}", &text[..from], &text[to..]), forms, wrong },
    _ => BrushForms { text, forms: String::new(), wrong },
  }
}

// The reserved words of bash.
const RESERVED: [&str; 21] = [
  "!", "[[", "]]", "case", "coproc", "do", "done", "elif", "else", "esac", "fi", "for", "function", "if", "in", "select", "then", "time", "until", "while", "{",
];

/// The word that text ends with, when it stands where the name of a command
/// does (PLAN 5.54, 12); None for another word, an empty one, and one with
/// more than the plain characters of a name.
#[napi]
pub fn command_word(text: String) -> Option<String> {
  use brush_parser::Token;
  // An open quote or `$(` is an error: no name of a command to complete.
  let tokens = brush_parser::tokenize_str(&text).ok()?;
  let (last, before) = tokens.split_last()?;
  let word = match last {
    Token::Word(w, span) if span.end.byte_offset == text.len() => w,
    _ => return None,
  };
  if !word.chars().all(|c| c.is_alphanumeric() || "_-.+[]!{:@%^,".contains(c)) {
    return None;
  }
  let mut command = true;
  // The word after `<` or `>` is a file: what comes after it is as before.
  let mut file = false;
  for t in before {
    match t {
      Token::Operator(o, _) => match o.as_str() {
        "|" | "|&" | "||" | "&&" | "&" | ";" | ";;" | ";&" | ";;&" | "(" | ")" | "\n" => {
          command = true;
          file = false;
        }
        _ => file = true,
      },
      Token::Word(_, _) if file => file = false,
      Token::Word(w, _) if command => {
        let starts = matches!(w.as_str(), "!" | "{" | "do" | "elif" | "else" | "if" | "then" | "time" | "until" | "while");
        let assigns = w.split_once('=').is_some_and(|(name, _)| is_bash_name(name.strip_suffix('+').unwrap_or(name)));
        command = starts || assigns;
      }
      Token::Word(_, _) => {}
    }
  }
  (command && !file).then(|| word.clone())
}

// A name of a variable of bash.
fn is_bash_name(w: &str) -> bool {
  w.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_') && w.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
}

// A name of JavaScript, as the transpiler takes one after `>$` of brushroom.
fn is_name(w: &str) -> bool {
  let mut c = w.chars();
  c.next().is_some_and(|c| c.is_ascii_alphabetic() || c == '_' || c == '$') && c.all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '$')
}

/// Whether the bash text stops at the end of the input, as a line of
/// `if` without `fi`, an open quote, or a here-document without its end:
/// the interactive mode of brush (shljs --brush, PLAN 5.54) reads on.
#[napi]
pub fn incomplete(text: String) -> bool {
  // A line that ends with a \ goes on, as in bash (brush takes the \ and
  // the newline away, and the text before is whole).
  let line = text.strip_suffix('\n').unwrap_or(&text);
  if line.chars().rev().take_while(|&c| c == '\\').count() % 2 == 1 {
    return true;
  }
  let options = brush_parser::ParserOptions::default();
  let mut parser = brush_parser::Parser::new(std::io::BufReader::new(text.as_bytes()), &options);
  match parser.parse_program() {
    Err(brush_parser::ParseError::ParsingAtEndOfInput) => true,
    Err(brush_parser::ParseError::Tokenizing { inner, .. }) => inner.is_incomplete(),
    _ => false,
  }
}

/// Stops the text that runs (on Ctrl-C): its call gives -1.
#[napi]
pub fn interrupt() {
  if let Some(stop) = RUNNING.lock().unwrap().as_ref() {
    // Node.js tells of SIGINT later than the handler of the addon, which has
    // stopped the text before by then: the next one is not meant.
    let hit = SIGINT_TEXT.swap(0, Ordering::SeqCst);
    if hit != 0 && hit != TEXT.load(Ordering::SeqCst) {
      return;
    }
    INTERRUPTED.store(true, Ordering::SeqCst);
    stop.stop();
  }
}

/// A text sent by `start`: `stop()` stops it, also before it begins; its
/// call then gives -1.
#[napi]
pub struct BrushRun {
  stop: Arc<Stop>,
}

#[napi]
impl BrushRun {
  #[napi]
  pub fn stop(&self) {
    self.stop.stopped.store(true, Ordering::SeqCst);
    self.stop.stop();
  }
}

fn pairs_of(v: Vec<Vec<String>>) -> Vec<(String, String)> {
  v.into_iter()
    .filter_map(|p| match p.as_slice() {
      [k, v] => Some((k.clone(), v.clone())),
      _ => None,
    })
    .collect()
}

fn send(job: Job) {
  let tx = match jobs().lock() {
    Ok(tx) => tx,
    Err(_) => {
      job.done.reject(Error::from_reason("brushroom: the shell is gone"));
      return;
    }
  };
  if let Err(e) = tx.send(Msg::Run(job)) {
    if let Msg::Run(job) = e.0 {
      job.done.reject(Error::from_reason("brushroom: the shell is gone"));
    }
  }
}

fn new_stop(pipes: Vec<String>) -> Arc<Stop> {
  Arc::new(Stop { stopped: AtomicBool::new(false), notify: tokio::sync::Notify::new(), pipes })
}

/// Runs the bash text in the shell, in the working directory cwd with the
/// environment env (pairs of a name and a value), and the standard input,
/// output and error of the process; the promise gives its status, or -1
/// when Ctrl-C stopped it. The shell runs one text at a time: the calls
/// wait in turn.
#[napi]
pub fn run<'a>(env_js: &'a Env, text: String, cwd: String, env: Vec<Vec<String>>) -> Result<Object<'a>> {
  let (done, promise) = env_js.create_deferred::<i32, Box<dyn FnOnce(Env) -> Result<i32> + Send>>()?;
  send(Job { text, cwd, env: pairs_of(env), extra: Vec::new(), files: [None, None, None], connect: Vec::new(), stop: new_stop(Vec::new()), done });
  Ok(promise)
}

/// As `run`, with extra (pairs, NAME=value before brushroom) in the
/// environment of this text only, and pipes for the standard input, output
/// and error whose io is true (PLAN 5.54 stage 3). Gives
/// { done, fds, names, run }: done is the promise of the status (-1 when it
/// was stopped), and run the BrushRun. On Unix, fds are the file
/// descriptors of the ends of the pipes that ShlJS has (the one it writes
/// for 0, those it reads for 1 and 2; -1 where io is false), which are
/// ShlJS's to close. On Windows, names are the names of named pipes, which
/// ShlJS connects to ("" where io is false); fds are all -1.
#[napi]
pub fn start<'a>(env_js: &'a Env, text: String, cwd: String, env: Vec<Vec<String>>, extra: Vec<Vec<String>>, io: Vec<bool>) -> Result<Object<'a>> {
  let mut files: [Option<brush_core::openfiles::OpenFile>; 3] = [None, None, None];
  let mut ours: Vec<Option<pipes::Ours>> = vec![None, None, None];
  let mut connect = Vec::new();
  for fd in 0..3 {
    if !io.get(fd).copied().unwrap_or(false) {
      continue;
    }
    // On an error, the pipes made before it are closed as files and ours
    // are dropped.
    let (theirs, end, waiting) = pipes::make(fd)?;
    files[fd] = Some(theirs);
    ours[fd] = Some(end);
    connect.extend(waiting);
  }
  let fds: Vec<i64> = ours.iter_mut().map(|o| o.take().map_or(-1, pipes::Ours::into_fd)).collect();
  let names: Vec<String> = (0..3).map(|fd| connect.iter().find(|w| w.fd == fd).map_or_else(String::new, |w| w.name.clone())).collect();
  let (done, promise) = env_js.create_deferred::<i32, Box<dyn FnOnce(Env) -> Result<i32> + Send>>()?;
  let stop = new_stop(connect.iter().map(|w| w.name.clone()).collect());
  let handle = BrushRun { stop: stop.clone() };
  send(Job { text, cwd, env: pairs_of(env), extra: pairs_of(extra), files, connect, stop, done });
  let mut obj = Object::new(env_js)?;
  obj.set_named_property("done", promise)?;
  obj.set_named_property("fds", fds)?;
  obj.set_named_property("names", names)?;
  obj.set_named_property("run", handle)?;
  Ok(obj)
}

// The pipes of |$, <$, >$ and 2>$ (PLAN 5.54 stage 3). make(fd) gives the
// end that brush gets (the read end for its standard input, fd 0, else the
// write end), the other end for ShlJS (Ours), and, on Windows, the named
// pipe that the text waits on before it runs (Waiting).
#[cfg(unix)]
mod pipes {
  use napi::{Error, Result};
  use std::os::fd::{IntoRawFd, OwnedFd};

  // Closed when dropped, till into_fd gives it to ShlJS.
  pub struct Ours(OwnedFd);

  impl Ours {
    pub fn into_fd(self) -> i64 {
      i64::from(self.0.into_raw_fd())
    }
  }

  pub struct Waiting {
    pub fd: usize,
    pub name: String,
  }

  pub fn make(fd: usize) -> Result<(brush_core::openfiles::OpenFile, Ours, Option<Waiting>)> {
    let (reader, writer) = std::io::pipe().map_err(|e| Error::from_reason(format!("brushroom: a pipe: {e}")))?;
    Ok(if fd == 0 {
      (reader.into(), Ours(writer.into()), None)
    } else {
      (writer.into(), Ours(reader.into()), None)
    })
  }

  pub fn wait(_: &Waiting) -> std::result::Result<(), String> {
    Ok(())
  }

  pub fn unblock(_: &str) {}
}

// On Windows, a file descriptor cannot go to Node.js, whose C runtime has
// its own: the addon makes a named pipe of one instance (the server end,
// which brush gets), and ShlJS connects to it by its name with net.connect
// (S9, shima3/shljs#256). The handle is not inherited; brush duplicates it
// for an external command, as it does a file.
#[cfg(windows)]
mod pipes {
  use napi::{Error, Result};
  use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
  use std::sync::atomic::{AtomicU64, Ordering};

  type Handle = *mut std::ffi::c_void;

  #[link(name = "kernel32")]
  extern "system" {
    fn CreateNamedPipeW(name: *const u16, open_mode: u32, pipe_mode: u32, max_instances: u32, out_size: u32, in_size: u32, timeout: u32, security: *mut std::ffi::c_void) -> Handle;
    fn ConnectNamedPipe(pipe: Handle, overlapped: *mut std::ffi::c_void) -> i32;
    fn GetNamedPipeClientProcessId(pipe: Handle, pid: *mut u32) -> i32;
    fn CreateFileW(name: *const u16, access: u32, share: u32, security: *mut std::ffi::c_void, disposition: u32, flags: u32, template: Handle) -> Handle;
    fn CloseHandle(handle: Handle) -> i32;
  }

  const PIPE_ACCESS_INBOUND: u32 = 0x1;
  const PIPE_ACCESS_OUTBOUND: u32 = 0x2;
  const FILE_FLAG_FIRST_PIPE_INSTANCE: u32 = 0x0008_0000;
  const PIPE_REJECT_REMOTE_CLIENTS: u32 = 0x8;
  const ERROR_PIPE_CONNECTED: i32 = 535;
  // The client connected and has closed already (ShlJS gave no input).
  const ERROR_NO_DATA: i32 = 232;

  static COUNT: AtomicU64 = AtomicU64::new(0);

  pub struct Ours;

  impl Ours {
    pub fn into_fd(self) -> i64 {
      -1
    }
  }

  // The handle is owned by the OpenFile in the files of the Job, which
  // lives longer than the wait.
  pub struct Waiting {
    pub fd: usize,
    pub name: String,
    handle: usize,
  }

  pub fn make(fd: usize) -> Result<(brush_core::openfiles::OpenFile, Ours, Option<Waiting>)> {
    let name = format!(r"\\.\pipe\shljs-brush-{}-{}", std::process::id(), COUNT.fetch_add(1, Ordering::SeqCst));
    let wide: Vec<u16> = name.encode_utf16().chain(std::iter::once(0)).collect();
    let access = if fd == 0 { PIPE_ACCESS_INBOUND } else { PIPE_ACCESS_OUTBOUND };
    // SAFETY: wide is a NUL-terminated string; with no security attributes,
    // the handle is not inherited.
    let h = unsafe { CreateNamedPipeW(wide.as_ptr(), access | FILE_FLAG_FIRST_PIPE_INSTANCE, PIPE_REJECT_REMOTE_CLIENTS, 1, 65536, 65536, 0, std::ptr::null_mut()) };
    if h as isize == -1 {
      return Err(Error::from_reason(format!("brushroom: a named pipe: {}", std::io::Error::last_os_error())));
    }
    // SAFETY: h is a handle that CreateNamedPipeW has just given.
    let owned = unsafe { OwnedHandle::from_raw_handle(h) };
    let handle = owned.as_raw_handle() as usize;
    let file: brush_core::openfiles::OpenFile = if fd == 0 { std::io::PipeReader::from(owned).into() } else { std::io::PipeWriter::from(owned).into() };
    Ok((file, Ours, Some(Waiting { fd, name, handle })))
  }

  // Waits for a client to connect, and sees that it is this process:
  // ShlJS, or unblock. The name can be guessed, and with the default
  // security another user could connect first and read the output (M4's
  // review of shima3/shljs#257).
  pub fn wait(w: &Waiting) -> std::result::Result<(), String> {
    // SAFETY: the handle is open (see Waiting).
    if unsafe { ConnectNamedPipe(w.handle as Handle, std::ptr::null_mut()) } == 0 {
      let e = std::io::Error::last_os_error();
      if !matches!(e.raw_os_error(), Some(ERROR_PIPE_CONNECTED) | Some(ERROR_NO_DATA)) {
        return Err(format!("brushroom: {}: {e}", w.name));
      }
    }
    let mut pid = 0u32;
    // SAFETY: as above; pid is a u32 to write.
    let known = unsafe { GetNamedPipeClientProcessId(w.handle as Handle, &mut pid) } != 0;
    if known && pid != std::process::id() {
      return Err(format!("brushroom: {}: another process (pid {pid}) connected to it", w.name));
    }
    Ok(())
  }

  // Ends the wait of a text that is stopped: connects to the pipe and
  // closes it at once. Does nothing when ShlJS has connected already (the
  // pipe is busy) or when it is gone.
  pub fn unblock(name: &str) {
    const GENERIC_READ: u32 = 0x8000_0000;
    const GENERIC_WRITE: u32 = 0x4000_0000;
    const OPEN_EXISTING: u32 = 3;
    let wide: Vec<u16> = name.encode_utf16().chain(std::iter::once(0)).collect();
    for access in [GENERIC_READ, GENERIC_WRITE] {
      // SAFETY: wide is a NUL-terminated string.
      let h = unsafe { CreateFileW(wide.as_ptr(), access, 0, std::ptr::null_mut(), OPEN_EXISTING, 0, std::ptr::null_mut()) };
      if h as isize != -1 {
        // SAFETY: h is a handle that CreateFileW has just given.
        unsafe { CloseHandle(h) };
        return;
      }
    }
  }
}

#[cfg(not(any(unix, windows)))]
mod pipes {
  use napi::{Error, Result};

  pub struct Ours;

  impl Ours {
    pub fn into_fd(self) -> i64 {
      -1
    }
  }

  pub struct Waiting {
    pub fd: usize,
    pub name: String,
  }

  pub fn make(_: usize) -> Result<(brush_core::openfiles::OpenFile, Ours, Option<Waiting>)> {
    Err(Error::from_reason("brushroom: |$, <$, >$ and 2>$ are not made on this OS"))
  }

  pub fn wait(_: &Waiting) -> std::result::Result<(), String> {
    Ok(())
  }

  pub fn unblock(_: &str) {}
}
