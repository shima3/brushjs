#!/usr/bin/env node
// brushjs [--version] [--help]
// Runs an interactive REPL with brush mode.

import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const srcBase = pathToFileURL(join(__dirname, "..", "src")).href;

async function main() {
  const { loadBrush } = await import(`${srcBase}/brush.js`);
  const { startRepl } = await import(`${srcBase}/repl.js`);

  function usage() {
    process.stderr.write("usage: brushjs [--version] [--help]\n");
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
  if (argv.length > 1) {
    usage();
  }

  if (argv[0] === "--version" || argv[0] === "-v") {
    version();
  }

  if (argv[0] === "--help" || argv[0] === "-h") {
    usage();
  }

  // Load the brush addon if available.
  let brush = null;
  try {
    brush = loadBrush();
  } catch (e) {
    if (e.code === "MODULE_NOT_FOUND") {
      process.stderr.write("brushjs: no brush addon: install @shima3/shljs-brush\n");
      // Start in JS mode without brush.
      startRepl({ brush: null });
      return;
    }
    throw e;
  }

  // Start the REPL.
  startRepl({ brush });
}

main();
