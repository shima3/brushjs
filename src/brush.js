// Where the addon of brushroom is. The published package has it as
// optionalDependencies. The clone may have a built one too.
// Exported as a function so the REPL can call it on demand.

import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const __dirname = join(fileURLToPath(import.meta.url), "..");

let loaded = null;

export function loadBrush() {
  if (loaded !== null) return loaded;

  const next = join(__dirname, "..", "brush", "shljs-brush.node");
  const lib = { darwin: "libshljs_brush.dylib", win32: "shljs_brush.dll" }[process.platform] ?? "libshljs_brush.so";
  const built = join(__dirname, "..", "brush", "target", "release", lib);

  const osName = (() => {
    const { platform, arch } = process;
    if (platform === "darwin" && arch === "arm64") return "@shima3/shljs-brush-darwin-arm64";
    if (platform === "win32" && arch === "x64") return "@shima3/shljs-brush-win32-x64-msvc";
    if (platform === "linux" && (arch === "x64" || arch === "arm64")) {
      try {
        const glibc = process.report?.getReport?.().header?.glibcVersionRuntime;
        if (glibc) return `@shima3/shljs-brush-${arch === "x64" ? "linux-x64" : "linux-arm64"}-gnu`;
      } catch {}
    }
    return null;
  })();

  function dlopen(file) {
    const m = { exports: {} };
    process.dlopen(m, file);
    return m.exports;
  }

  try {
    if (existsSync(next)) return (loaded = dlopen(next));
    if (existsSync(built)) return (loaded = dlopen(built));
    if (osName) {
      try {
        loaded = require(osName);
        return loaded;
      } catch {}
    }
  } catch {}

  const e = new Error("shljs-brush: the addon is not there: install @shima3/shljs-brush or build in a ShlJS clone");
  e.code = "MODULE_NOT_FOUND";
  throw e;
}
