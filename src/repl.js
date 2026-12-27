// The interactive mode of brushjs: Node.js's repl with brush mode.
// A line of $ switches between JavaScript mode (prompt "> ") and
// brush mode (prompt "brush$ ").

import { createRequire } from "node:module";
import { existsSync, mkdirSync, readFileSync, renameSync, copyFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { start as nodeStartRepl } from "node:repl";
import { brushGlobal } from "./brush.js";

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

// The addon has no call for the names of the exported variables, and unsets
// those that are not in the environment it gets before each text. So the
// shell lists them at the end of the text of the line itself, in a variable
// that is read and unset after it; $? stays that of the line.
const EXPORTS = "__brushjs_exports";
const LIST_EXPORTS = `{ ${EXPORTS}=$?; ${EXPORTS}="$${EXPORTS} $(builtin compgen -e)"; (exit "\${${EXPORTS}%% *}"); } 2>/dev/null`;

// The text of a line with the list. One that goes on (an open quote or
// here-document, a last \) would take the list as its own: it stays as is.
function withExports(brush, line) {
  return line.endsWith("\\") || brush.incomplete(line) ? line : `${line}\n${LIST_EXPORTS}`;
}

// Takes what export and unset in a brush line did into process.env, which
// is the environment of the next line. env is what the line had.
function carryExports(brush, env) {
  const list = brush.get(EXPORTS)?.value;
  if (list === undefined) return; // stopped before its end
  brush.unset(EXPORTS);
  const names = list.split(/\s+/).slice(1).filter(Boolean);
  if (!names.length) return;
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

// The status of a line has 256 added when it ended the shell: by exit, but
// also by an error, as of the syntax, after which an interactive shell goes
// on. This function, in the shell from the start, marks exit; one in a
// subshell marks only the subshell.
const EXIT = "__brushjs_exit";
const DEFINE_EXIT = `exit() { ${EXIT}=$?; builtin exit "\${@:-$${EXIT}}"; }`;

// Whether the line called exit. It takes the mark away.
function exited(brush) {
  if (brush.get(EXIT) == null) return false;
  brush.unset(EXIT);
  return true;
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

  globalThis.brushjs = {
    version: version(),
    get mode() { return currentMode; },
  };
  if (hasBrush) {
    globalThis.brush = brushGlobal(brush);
    await runBrushLine(DEFINE_EXIT, brush);
  }

  // Before the REPL starts, as that shows the first prompt.
  if (rc) runRc();

  // Use Node.js's built-in REPL with custom eval that delegates to line handler.
  const repl = nodeStartRepl({
    prompt: hasBrush ? PROMPTS.brush : PROMPTS.js,
    useGlobal: true,
    input: process.stdin,
    output: process.stdout,
    eval: (cmd, context, filename, callback) => {
      // We don't use eval - we handle everything in the 'line' event.
      // Just return without doing anything.
    },
  });

  const displayPrompt = () => {
    if (!exiting) repl.displayPrompt();
  };

  // One line at a time, as pasted or piped lines come at once: each starts
  // in the directory and the mode that the one before it left.
  let queue = Promise.resolve();
  repl.on("line", (line) => {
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

    if (currentMode === "brush" && hasBrush) {
      // Wait for brush command to complete before showing prompt.
      try {
        exitCode = await runBrushLine(line, currentBrush);
      } catch (e) {
        process.stderr.write(`brushjs: brushroom: ${e.message}\n`);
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
        console.log(result);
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

  // SIGINT handler.
  process.on("SIGINT", () => {
    if (hasBrush && currentMode === "brush" && currentBrush) {
      currentBrush.interrupt?.();
    }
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
      withExports(brush, line),
      cwd,
      Object.entries(env),
      [],  // extra env (NAME=value pairs for this command only)
      [false, false, false]  // io: [stdin, stdout, stderr] - all inherit
    );

    // Wait for the command to complete.
    const status = await r.done;
    if (exited(brush) && status >= 256) return status - 256;
    carryCwd(brush);
    carryExports(brush, env);

    if (typeof status === "string") {
      // Error occurred.
      process.stderr.write(`brushjs: brushroom: ${status}\n`);
    } else if (status === -1) {
      // Interrupted.
      process.stderr.write("brushjs: brushroom: interrupted\n");
    }
    // status === 0 means success, nothing to report.
  } catch (e) {
    process.stderr.write(`brushjs: brushroom: ${e.message}\n`);
  }
  return null;
}
