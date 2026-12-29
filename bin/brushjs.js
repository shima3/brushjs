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
    else if (arg.startsWith("-") && scriptFile) { scriptArgs.push(arg); }
    else if (arg.startsWith("-")) { usage(); }
    else if (scriptFile) { scriptArgs.push(arg); }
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
    const r = await brush.start(prepped, process.cwd(), Object.entries(process.env), [], [false, false, false]);
    const status = await r.done;
    if (typeof status === "string") {
      process.stderr.write(`brushjs: ${status}\n`);
      process.exit(1);
    }
    process.exit(typeof status === "number" ? status & 255 : 0);
    return;
  }

  // Run eval code: evaluate once, no output, exit on error.
  if (evalCode !== null) {
    // -e '' is like Node.js: silently exit 0.
    if (evalCode === "") { process.exit(0); }
    try {
      globalThis.require = createRequire(join(process.cwd(), "[eval]"));
      globalThis.brush = brushGlobal(brush);
      const { Script } = await import("node:vm");
      const script = new Script(evalCode, { filename: "[eval]" });
      script.runInThisContext();
    } catch (err) {
      process.stderr.write(`${err.message}\n`);
      process.exit(1);
    }
    return;
  }

  // Start the REPL.
  startRepl({ brush });
}

main();
