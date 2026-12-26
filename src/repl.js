// The interactive mode of brushjs: Node.js's repl with brush mode.
// A line of $ switches between JavaScript mode (prompt "> ") and
// brush mode (prompt "$ ").

import { createRequire } from "node:module";
import { existsSync, mkdirSync, readFileSync, renameSync, copyFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { start as nodeStartRepl } from "node:repl";
import { loadBrush } from "./brush.js";

const require = createRequire(import.meta.url);
const PROMPTS = { js: "> ", sh: "$ ", brush: "brush$ " };

// The rc file: $XDG_CONFIG_HOME/brushjs/rc.shljs or ~/.config/brushjs/rc.shljs.
export function rcPath() {
  const xdg = process.env.XDG_CONFIG_HOME;
  return join(xdg && isAbsolute(xdg) ? xdg : join(homedir(), ".config"), "brushjs", "rc.shljs");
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

// The PWD state of the brush shell.
let brushPwd = null;

function brushOver(env) {
  if (!brushPwd || brushPwd.cwd !== process.cwd()) return env;
  const isWin = process.platform === "win32";
  const k = (n) => isWin ? n.toUpperCase() : n;
  return env
    .filter(([n]) => !Object.hasOwn(brushPwd.vars, k(n)))
    .concat(Object.entries(brushPwd.vars).filter(([, v]) => v !== undefined));
}

function brushCarry(r, brush) {
  if (!r.error && !r.interrupted) {
    const vars = {};
    for (const n of ["PWD", "OLDPWD"]) {
      const v = brush.get(n);
      if (v) vars[n] = v.value;
    }
    const pwd = brush.cwd();
    if (typeof pwd === "string" && pwd !== "" && pwd !== process.cwd()) {
      try {
        process.chdir(pwd);
        if (process.platform !== "win32") {
          process.env.OLDPWD = pwd;
          process.env.PWD = pwd;
        }
      } catch (e) {
        process.stderr.write(`brushjs: brushroom: cd ${pwd}: ${e.message}\n`);
      }
    }
    brushPwd = { cwd: process.cwd(), vars };
  }
}

export function greet() {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return;
  process.stdout.write("Welcome to brushjs.\n$ switches between JavaScript and brush mode.\nIt is in JavaScript mode now.\n");
}

export async function startRepl({ rc = true, brush = null, noVersion = false } = {}) {
  const hasBrush = Boolean(brush);

  if (!noVersion && hasBrush) {
    if (process.stdin.isTTY && process.stdout.isTTY) {
      try {
        process.stdout.write("Brush addon available\n");
      } catch {}
    }
  }

  greet();

  let currentMode = hasBrush ? "brush" : "js";
  let exiting = false;
  let currentBrush = brush;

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

  // Handle line input manually: process, wait for brush, then display prompt.
  repl.on("line", async (line) => {
    if (exiting) return;

    const trimmed = line.trim();
    if (trimmed === "") {
      repl.displayPrompt();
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
      repl.displayPrompt();
      return;
    }

    if (currentMode === "brush" && hasBrush) {
      // Wait for brush command to complete before showing prompt.
      try {
        await runBrushLine(line, currentBrush);
      } catch (e) {
        process.stderr.write(`brushjs: brushroom: ${e.message}\n`);
      }
      repl.displayPrompt();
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
      repl.displayPrompt();
    } catch (error) {
      process.stderr.write(`${error.message}\n`);
      repl.displayPrompt();
    }
  });

  repl.on("exit", () => {
    exiting = true;
    process.exit(0);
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

  // Run rc file.
  if (rc) {
    const path = rcPath();
    const text = readRc(path);
    if (text) {
      try {
        const { Script } = require("node:vm");
        const script = new Script(text, { filename: "rc.shljs" });
        script.runInThisContext();
      } catch (e) {
        process.stderr.write(`brushjs: rc: ${e.message}\n`);
      }
    }
  }

  repl.displayPrompt();
}

async function runBrushLine(line, brush) {
  try {
    // brush.start(text, cwd, env, extraEnv, ioFlags) returns { done, fds, names, run }
    // done is a promise that resolves to status code (0=success, -1=interrupted, or error string)
    const r = await brush.start(
      line,
      process.cwd(),
      Object.entries(process.env),
      [],  // extra env (NAME=value pairs for this command only)
      [false, false, false]  // io: [stdin, stdout, stderr] - all inherit
    );

    // Wait for the command to complete.
    const status = await r.done;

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
}
