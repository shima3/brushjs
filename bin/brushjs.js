#!/usr/bin/env node
// brushjs [--version] [--help] [-e code] [file]
// Runs an interactive REPL with brush mode, or a script file.

import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";

const __dirname = dirname(fileURLToPath(import.meta.url));
const srcBase = pathToFileURL(join(__dirname, "..", "src")).href;

async function main() {
  const { loadBrush, noBrushMessage } = await import(`${srcBase}/brush.js`);
  const { startRepl } = await import(`${srcBase}/repl.js`);

  function usage() {
    process.stderr.write("usage: brushjs [--version] [--help] [-e code] [file]\n");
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

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--version" || arg === "-v") { version(); }
    else if (arg === "--help" || arg === "-h") { usage(); }
    else if (arg === "-e" && i + 1 < argv.length) { evalCode = argv[++i]; }
    else if (arg.startsWith("-")) { usage(); }
    else if (scriptFile) { usage(); }
    else { scriptFile = arg; }
  }

  // Load the brush addon if available.
  let brush = null;
  try {
    brush = loadBrush();
  } catch (e) {
    if (e.code === "MODULE_NOT_FOUND") {
      process.stderr.write(`brushjs: ${noBrushMessage()}\n`);
      // Start in JS mode without brush.
      startRepl({ brush: null });
      return;
    }
    throw e;
  }

  // Pipe eval code or a script file to stdin.
  if (evalCode || scriptFile) {
    const content = evalCode ?? readFileSync(scriptFile, "utf8");
    const input = Readable.from(content);
    input.pause(); // Don't emit data until the REPL requests it.
    startRepl({ brush, scriptMode: true, input, mode: evalCode ? "js" : "brush" });
    return;
  }

  // Start the REPL.
  startRepl({ brush });
}

main();
