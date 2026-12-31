// The interactive mode of BrushJS: Node.js's repl with brush mode.
// A line of $ switches between JavaScript mode (prompt "> ") and
// brush mode (prompt "brush$ ").

import { createRequire } from "node:module";
import { existsSync, mkdirSync, readFileSync, renameSync, copyFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { start as nodeStartRepl } from "node:repl";
import { brushAddonVersion, brushGlobal } from "./brush.js";
import { completeBrush } from "./complete.js";

const require = createRequire(import.meta.url);
const __dirname = join(fileURLToPath(import.meta.url), "..");
const PROMPTS = { js: "> ", sh: "$ ", brush: "brush$ " };

// The user's rc file: $XDG_CONFIG_HOME/brushjs/rc.brushjs or
// ~/.config/brushjs/rc.brushjs.
export function rcPath() {
  const xdg = process.env.XDG_CONFIG_HOME;
  return join(xdg && isAbsolute(xdg) ? xdg : join(homedir(), ".config"), "brushjs", "rc.brushjs");
}

// The history: $XDG_STATE_HOME/brushjs/history.
export function historyPath() {
  const xdg = process.env.XDG_STATE_HOME;
  return join(xdg && isAbsolute(xdg) ? xdg : join(homedir(), ".local", "state"), "brushjs", "history");
}

function prepareHistory(path) {
  mkdirSync(join(path, ".."), { recursive: true });
  const old = join(homedir(), ".brushjs_history");
  if (existsSync(path) || !existsSync(old)) return;
  try {
    renameSync(old, path);
  } catch (error) {
    if (error.code !== "EXDEV") throw error;
    copyFileSync(old, path);
    require("node:fs").unlinkSync(old);
  }
  process.stderr.write(`brushjs: moved the history ${old} to ${path}\n`);
}

function readRc(path) {
  try {
    return readFileSync(path, "utf8");
  } catch (e) {
    if (e.code !== "ENOENT") process.stderr.write(`brushjs: ${path}: ${e.message}\n`);
    return null;
  }
}

// The working directory, or null when it was removed.
function processCwd() {
  try {
    return process.cwd();
  } catch {
    return null;
  }
}

// Where the last brush line left the shell: its directory by the name that
// cd used (a symbolic link stays one), the same one as process.cwd() gives
// it, and PWD and OLDPWD. When process.cwd() is another one, JavaScript has
// changed it since, and the shell goes there.
let shellDir = { cwd: processCwd(), dir: processCwd(), vars: {} };

// The working directory and the environment for the next brush line.
function brushPlace() {
  const cwd = processCwd();
  const env = { ...process.env };
  if (cwd === shellDir.cwd) return { cwd: shellDir.dir ?? homedir(), env: { ...env, ...shellDir.vars } };
  delete env.PWD;
  return { cwd, env };
}

// Takes the directory that cd in a brush line went to into the process.
function carryCwd(brush) {
  const dir = brush.cwd();
  if (dir !== shellDir.dir || processCwd() !== shellDir.cwd) {
    try {
      process.chdir(dir);
    } catch (e) {
      // The directory may have been removed; the shell stays in it.
      if (e.code !== "ENOENT") process.stderr.write(`brushjs: cd ${dir}: ${e.message}\n`);
    }
  }
  const vars = {};
  for (const name of ["PWD", "OLDPWD"]) {
    const value = brush.get(name)?.value;
    if (value == null) continue;
    vars[name] = value;
    // On Windows, PWD of the shell may not be a path for other programs.
    if (process.platform !== "win32") process.env[name] = value;
  }
  shellDir = { cwd: processCwd(), dir, vars };
}

// Takes what export and unset in a brush line did into process.env, which
// is the environment of the next line. env is what the line had. The addon
// 0.1.0 does not tell the names: there, an export ends with its line.
function carryExports(brush, env) {
  const names = brush.exported?.();
  if (!names?.length) return;
  const key = (n) => process.platform === "win32" ? n.toUpperCase() : n;
  // carryCwd has PWD and OLDPWD; _ is the last argument.
  const other = (n) => !["PWD", "OLDPWD", "_"].includes(key(n)) && /^[A-Za-z_]\w*$/.test(n);
  for (const name of names.filter(other)) {
    const v = brush.get(name);
    if (v?.kind === "string" && v.value !== env[name]) process.env[name] = v.value;
  }
  const kept = new Set(names.map(key));
  for (const name of Object.keys(env).filter(other)) {
    if (!kept.has(key(name))) delete process.env[name];
  }
}

// The version in package.json.
export function version() {
  try {
    return JSON.parse(readFileSync(join(__dirname, "..", "package.json"), "utf8")).version;
  } catch {
    return "?";
  }
}

// Runs the user's rc file, or the standard one (lib/rc.brushjs) without it.
function runRc() {
  let path = rcPath();
  let text = readRc(path);
  if (text === null) {
    path = join(__dirname, "..", "lib", "rc.brushjs");
    text = readRc(path);
  }
  if (text === null) return;
  // The REPL gives require too, but only after the rc file has run.
  globalThis.require ??= createRequire(join(process.cwd(), "rc.brushjs"));
  try {
    const { Script } = require("node:vm");
    new Script(text, { filename: path }).runInThisContext();
  } catch (e) {
    process.stderr.write(`brushjs: ${path}: ${e?.message ?? e}\n`);
  }
}

export async function startRepl({ rc = true, brush = null } = {}) {
  const hasBrush = Boolean(brush);

  let currentMode = hasBrush ? "brush" : "js";
  let exiting = false;
  let exitCode = null; // of exit in a brush line, after which no line runs
  let currentBrush = brush;
  let running = null; // the brush line that runs, for Ctrl-C

  globalThis.brushjs = {
    version: version(),
    addonVersion: hasBrush ? brushAddonVersion() : null,
    get mode() { return currentMode; },
  };
  if (hasBrush) globalThis.brush = brushGlobal(brush);

  // Before the REPL starts, as that shows the first prompt.
  if (rc) runRc();

  // Use Node.js's built-in REPL with custom eval that delegates to line handler.
  let completing = false; // Tab in JavaScript mode, until its names are there
  const repl = nodeStartRepl({
    prompt: hasBrush ? PROMPTS.brush : PROMPTS.js,
    useGlobal: true,
    input: process.stdin,
    output: process.stdout,
    eval: (cmd, context, filename, callback) => {
      // We don't use eval - we handle everything in the 'line' event.
      // Only Tab in JavaScript mode needs it, for the value before a dot. It
      // waits for the answer with the input paused: without one, nothing kept
      // Node.js running, and BrushJS ended.
      if (!completing) return;
      let result;
      try {
        const { Script } = require("node:vm");
        result = new Script(cmd, { filename }).runInThisContext();
      } catch (e) {
        return callback(e);
      }
      callback(null, result);
    },
  });

  // In brush mode, Tab completes names of commands and files, not JavaScript.
  const completeJs = repl.completer;
  repl.completer = (line, callback) => {
    if (currentMode === "brush") {
      // .exit and the like are for the REPL in every mode.
      const [, start] = /^\s*\.(\w+)$/.exec(line) ?? [];
      const commands = start ? Object.keys(repl.commands).filter((n) => n.startsWith(start)) : [];
      if (commands.length) callback(null, [commands, start]);
      else callback(null, completeBrush(currentBrush, line, running !== null));
      return;
    }
    completing = true;
    completeJs.call(repl, line, (...result) => {
      completing = false;
      callback(...result);
    });
  };

  const displayPrompt = () => {
    if (!exiting) repl.displayPrompt();
  };

  // While a brush line runs, the terminal is the command's: in its usual
  // mode, where Ctrl-C is SIGINT, and with its input not read here. The line
  // editor has it in raw mode, where Ctrl-C is only a character.
  const terminal = Boolean(process.stdin.isTTY && repl.terminal);
  let wasBlocking = true;
  async function lendTerminal() {
    if (!terminal || exiting) return;
    repl.pause();
    // Node.js stops the read a tick after pause(). On Windows, changing the
    // mode before that starts a read in line mode, and when that one stops,
    // the console puts the cursor back over what the command has written.
    if (process.platform === "win32") await new Promise(setImmediate);
    process.stdin.setRawMode(false);
    // Node.js reads it without blocking; a command such as cat cannot.
    wasBlocking = currentBrush.stdinBlocking?.(true) ?? true;
  }
  function takeTerminal() {
    if (!terminal || exiting) return;
    if (!wasBlocking) currentBrush.stdinBlocking(false);
    process.stdin.setRawMode(true);
    repl.resume();
  }

  // One line at a time, as pasted or piped lines come at once: each starts
  // in the directory and the mode that the one before it left.
  let queue = Promise.resolve();
  // Node.js's own listener would take each line that starts with a dot as a
  // command of the REPL, also ./script. It gets an empty line instead, by
  // which it knows that Ctrl-C was not pressed twice; runLine has the
  // commands.
  const [nodeLine] = repl.listeners("line");
  if (nodeLine) repl.removeListener("line", nodeLine);
  repl.on("line", (line) => {
    if (!repl.editorMode) nodeLine?.call(repl, ""); // .load is in editor mode
    queue = queue.then(() => runLine(line));
  });

  // Handle line input manually: process, wait for brush, then display prompt.
  async function runLine(line) {
    if (exitCode !== null) return;

    const trimmed = line.trim();
    if (trimmed === "") {
      displayPrompt();
      return;
    }

    // $ switches mode.
    if (trimmed === "$") {
      if (hasBrush) {
        currentMode = currentMode === "brush" ? "js" : "brush";
      } else {
        currentMode = currentMode === "sh" ? "js" : "sh";
      }
      repl.setPrompt(PROMPTS[currentMode]);
      displayPrompt();
      return;
    }

    // The commands of Node.js's REPL, such as .exit and .help, in every
    // mode. They show the prompt themselves.
    const [, name, rest] = /^\.(\S+)\s*(.*)$/.exec(trimmed) ?? [];
    if (name && Object.hasOwn(repl.commands, name)) {
      if (name === "exit") exitCode = 0;
      try {
        repl.commands[name].action.call(repl, rest);
      } catch (e) {
        // At the end of a piped input, there is no prompt to show.
        if (e.code !== "ERR_USE_AFTER_CLOSE") throw e;
      }
      return;
    }

    if (currentMode === "brush" && hasBrush) {
      // Wait for brush command to complete before showing prompt.
      try {
        running = { timer: null, stuck: false };
        await lendTerminal();
        exitCode = await runBrushLine(line, currentBrush);
      } catch (e) {
        process.stderr.write(`brushjs: brushroom: ${e.message}\n`);
      } finally {
        clearTimeout(running.timer);
        running = null;
        takeTerminal();
      }
      if (exitCode !== null) {
        if (!exiting) repl.close();
        return;
      }
      displayPrompt();
      return;
    }

    // JavaScript mode - evaluate the code and print result.
    try {
      const { Script } = require("node:vm");
      const script = new Script(line, { filename: "repl", eval: "var" });
      const result = script.runInThisContext();
      if (result !== undefined) {
        console.log(repl.writer(result)); // as Node.js's REPL shows it
      }
      displayPrompt();
    } catch (error) {
      process.stderr.write(`${error.message}\n`);
      displayPrompt();
    }
  }

  repl.on("exit", () => {
    exiting = true;
    // The lines before the end of a piped input still run.
    queue.finally(() => process.exit(exitCode ?? 0));
  });

  // Ctrl-C while a brush line runs. brush cannot stop a loop that runs only
  // commands of its own (while :; do :; done): then, a second Ctrl-C ends
  // BrushJS.
  process.on("SIGINT", () => {
    if (!running) return;
    if (running.stuck) process.exit(130);
    currentBrush.interrupt?.();
    running.timer ??= setTimeout((line) => {
      line.stuck = true;
      process.stderr.write("\nbrushjs: the command does not stop; Ctrl-C again ends BrushJS\n");
    }, 1000, running);
  });

  // Setup history.
  try {
    await prepareHistory(historyPath());
    if (repl.setupHistory) {
      repl.setupHistory(historyPath(), () => {});
    }
  } catch {}

  repl.displayPrompt();
}

// Runs a line in the shell. Gives the status of exit when the line had it,
// else null.
async function runBrushLine(line, brush) {
  try {
    const { cwd, env } = brushPlace();
    // brush.start(text, cwd, env, extraEnv, ioFlags) returns { done, fds, names, run }
    // done is a promise that resolves to status code (0=success, -1=interrupted, or error string)
    const r = await brush.start(
      line,
      cwd,
      Object.entries(env),
      [],  // extra env (NAME=value pairs for this command only)
      [false, false, false]  // io: [stdin, stdout, stderr] - all inherit
    );

    // Wait for the command to complete.
    const status = await r.done;
    // 256 is added to the status of exit, but also to that of an error, as
    // of the syntax, after which the REPL goes on. The addon 0.1.0 does not
    // tell them apart: there, exit does not end BrushJS.
    if (status >= 256 && brush.exited?.()) return status - 256;
    carryCwd(brush);
    carryExports(brush, env);

    if (typeof status === "string") {
      // Error occurred.
      process.stderr.write(`brushjs: brushroom: ${status}\n`);
    } else if (status === -1) {
      // Interrupted. The terminal has shown ^C, without the end of its line.
      process.stderr.write(process.stdin.isTTY ? "\n" : "brushjs: brushroom: interrupted\n");
    }
    // status === 0 means success, nothing to report.
  } catch (e) {
    process.stderr.write(`brushjs: brushroom: ${e.message}\n`);
  }
  return null;
}
