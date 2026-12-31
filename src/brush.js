// Where the addon of brushroom is. The published package has it as
// optionalDependencies. The clone may have a built one too.
// Exported as a function so the REPL can call it on demand.

import { createRequire } from "node:module";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const __dirname = join(fileURLToPath(import.meta.url), "..");

let loaded = null;
let loadedVersion = null;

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
    for (const file of [next, built]) {
      if (!existsSync(file)) continue;
      loaded = dlopen(file);
      loadedVersion = `${versionIn("../brush/package.json")} (local build)`;
      return loaded;
    }
    if (osName) {
      try {
        loaded = require(osName);
        loadedVersion = versionIn(`${osName}/package.json`);
        return loaded;
      } catch {}
    }
  } catch {}

  const e = new Error("shljs-brush: the addon is not there: install @shima3/shljs-brush or build it in a clone of BrushJS (npm run build-brush)");
  e.code = "MODULE_NOT_FOUND";
  throw e;
}

function versionIn(file) {
  try {
    return require(file).version;
  } catch {
    return "?";
  }
}

// The version of the addon that loadBrush loaded, or null. The addon does not
// tell its own: for one built in the clone, it is that of the source, which
// may have changed since the build.
export const brushAddonVersion = () => loadedVersion;

// What to tell the user when there is no addon. npm installs only the one of
// its OS, so the BrushJS of Windows, which WSL finds in PATH too, has none
// for Linux.
export function noBrushMessage() {
  const root = join(__dirname, "..");
  const here = `${process.platform}-${process.arch}`;
  const prefix = "shljs-brush-";
  let others = [];
  try {
    others = readdirSync(join(root, "node_modules", "@shima3")).filter((n) => n.startsWith(prefix)).map((n) => n.slice(prefix.length)).filter((n) => !`${n}-`.startsWith(`${here}-`));
  } catch {}
  const lines = [`no brush addon for ${here} in ${root}`];
  if (others.length) {
    lines.push(`  This BrushJS was installed on another OS (${others.join(", ")}). Install it on this one too:`);
  } else {
    lines.push("  Install BrushJS again, or build the addon (README.md, Building from source):");
  }
  lines.push("    npm install -g github:shima3/brushjs");
  if (others.length && process.platform !== "win32") lines.push("  If you have done so, run hash -r: the shell may remember where the other one is.");
  return lines.join("\n");
}

// A value of the addon ({ kind, value, keys, values }) as JavaScript has it.
function fromShell(v) {
  if (v == null) return undefined;
  if (v.kind === "string") return v.value;
  const to = v.kind === "indexed" ? [] : {};
  v.keys.forEach((k, i) => { to[k] = v.values[i]; });
  return to;
}

function toShell(name, value) {
  if (["string", "number", "bigint", "boolean"].includes(typeof value)) return { kind: "string", value: String(value) };
  if (value === null || typeof value !== "object") throw new TypeError(`brush.set: ${name}: ${value} is not a string, an array or an object`);
  return { kind: Array.isArray(value) ? "indexed" : "assoc", keys: Object.keys(value), values: Object.values(value).map(String) };
}

// The brush global: the variables of the shell as strings, arrays (indexed)
// and objects (associative arrays).
export function brushGlobal(addon) {
  return {
    get: (name) => fromShell(addon.get(name)),
    set: (name, value) => addon.set(name, toShell(name, value)),
    unset: (name) => addon.unset(name),
    names: () => addon.names(),
    cwd: () => addon.cwd(),
    interrupt: () => addon.interrupt(),
  };
}
