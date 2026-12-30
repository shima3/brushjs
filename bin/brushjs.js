#!/usr/bin/env node
// brushjs [--version] [--help] [-e code] [file [arg ...]]
// Runs an interactive REPL with brush mode, or a script file.

import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const srcBase = pathToFileURL(join(__dirname, "..", "src")).href;

async function main() {
  const { loadBrush, noBrushMessage, brushGlobal } = await import(`${srcBase}/brush.js`);
  const { startRepl } = await import(`${srcBase}/repl.js`);

  function usage() {
    process.stderr.write("usage: brushjs [--version] [--help] [-e code] [file [arg ...]]\n");
    process.exit(2);
  }

  function version() {
    try {
      const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
      process.stdout.write(`brushjs ${version}\n`);
      process.exit(0);
    } catch {
      process.stdout.write("brushjs ?\n");
      process.exit(0);
    }
  }

  const argv = process.argv.slice(2);
  let evalCode = null;
  let scriptFile = null;
  let scriptArgs = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--version" || arg === "-v") { version(); }
    else if (arg === "--help" || arg === "-h") { usage(); }
    else if (arg === "-e" && i + 1 < argv.length) { evalCode = argv[++i]; }
    else if (arg.startsWith("-")) { usage(); }
    else { scriptFile = arg; scriptArgs = argv.slice(i + 1); break; }
  }

  // Load the brush addon if available.
  let brush = null;
  try {
    brush = loadBrush();
  } catch (e) {
    if (e.code === "MODULE_NOT_FOUND") {
      // No addon: tell the user, then start in JS mode.
      // When there is a file or -e, the user likely wanted brush mode.
      if (scriptFile || evalCode !== null) {
        process.stderr.write(`brushjs: ${noBrushMessage()}\n`);
        process.exit(1);
      }
      process.stderr.write(`brushjs: ${noBrushMessage()}\n`);
      // Start in JS mode without brush.
      startRepl({ brush: null });
      return;
    }
    throw e;
  }

  // Run a script file: brush.start(full content, cwd, env, io) once.
  if (scriptFile) {
    // Cannot have both -e and a file.
    if (evalCode !== null) { usage(); }
    // Check file exists.
    let content;
    try { content = readFileSync(scriptFile, "utf8"); } catch (e) {
      process.stderr.write(`brushjs: ${scriptFile}: ${e.message}\n`);
      process.exit(2);
    }
    let prepped = content;
    // Prepend set -- ... to pass file arguments.
    if (scriptArgs.length) prepped = `set -- ${scriptArgs.map(s => `'${s.replace(/'/g, "'\\''")}'`).join(" ")}\n${content}`;
    // Ctrl-C ends the script, and BrushJS as bash: by SIGINT. The addon stops
    // the text first, but not a loop of only built-ins (while :; do :; done).
    // Without a listener, Node.js on macOS did not end (M1 in #20).
    const end = () => {
      process.off("SIGINT", interrupted);
      if (process.platform === "win32") process.exit(130);
      process.kill(process.pid, "SIGINT");
    };
    const interrupted = () => {
      brush.interrupt?.();
      setTimeout(end, 500);
    };
    process.on("SIGINT", interrupted);
    const r = await brush.start(prepped, process.cwd(), Object.entries(process.env), [], [false, false, false]);
    const status = await r.done;
    if (typeof status === "string") {
      process.stderr.write(`brushjs: ${status}\n`);
      process.exit(1);
    }
    if (status === -1) return end(); // stopped by Ctrl-C
    process.exit(status & 255); // 256 is added by exit and set -e
  }

  // Run the code of -e, as node -e does: Node.js shows an error with its
  // line and exits with 1, and waits for timers and promises.
  if (evalCode !== null) {
    globalThis.require = createRequire(join(process.cwd(), "[eval]"));
    globalThis.brush = brushGlobal(brush);
    const { Script } = await import("node:vm");
    new Script(evalCode, { filename: "[eval]" }).runInThisContext();
    return;
  }

  // Start the REPL.
  startRepl({ brush });
}

main();
