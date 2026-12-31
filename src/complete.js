// What Tab completes in brush mode: names of commands and of files. From
// src/repl.js of ShlJS (shima3/shljs, 03490fc, 2026-12-31), without its other
// modes.

import { accessSync, constants, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";

const windows = process.platform === "win32";

// The names that complete the last word of a line, as completeFile: of
// commands where one is written, else of files. busy: a line runs in the
// shell, which cannot tell its names before that ends. An addon built before
// they were there has no commandWord and names.
export function completeBrush(brush, line, busy = false) {
  // The repl of a terminal joins the lines of an input with \r.
  const word = brush.commandWord?.(line.replace(/\r/g, "\n"));
  if (word) {
    const own = busy ? [] : brush.names();
    // Only what comes after the word gets a `\`: `[` of /bin stays `[`. On
    // Windows the case may differ.
    const typed = (n) => (n.startsWith(word) ? word + escapeName(n.slice(word.length)) : escapeName(n));
    const names = new Set([...own.filter((n) => n.startsWith(word)), ...pathCommands(word).map(typed)]);
    if (names.size > 0) return [[...names].sort(), word];
  }
  return completeFile(line);
}

// The commands in PATH whose names start with start. On Windows, those with
// an extension of PATHEXT, in lower case and without .exe, as one types them
// (HOSTNAME.EXE of System32 and hostname.exe of Git are one name).
function pathCommands(start) {
  const same = (s) => (windows ? s.toLowerCase() : s);
  const exts = windows ? (process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD").toLowerCase().split(";") : null;
  const found = [];
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    let names;
    try {
      names = readdirSync(dir || ".");
    } catch {
      continue;
    }
    for (const name of names) {
      if (!same(name).startsWith(same(start))) continue;
      if (exts && !exts.some((e) => e && same(name).endsWith(e))) continue;
      try {
        const path = join(dir || ".", name);
        accessSync(path, constants.X_OK);
        if (statSync(path).isFile()) found.push(windows ? same(name).replace(/\.exe$/, "") : name);
      } catch {
        // Not one that runs.
      }
    }
  }
  return found;
}

// The index of the close that ends what begins before i in s, or -1: the `}`
// of `${`, or a quote. It is for Tab only, and does not know comments.
function closeOf(s, i, close) {
  for (; i < s.length; i++) {
    const c = s[i];
    if (c === close) return i;
    if (c === "\\") { i++; continue; }
    if (close === "}" && /[{'"`]/.test(c)) i = closeOf(s, i + 1, c === "{" ? "}" : c);
    if (i < 0) return -1;
  }
  return -1;
}

// The last word of a line: {word, text, quote, value, escape}. word is as it
// is typed and text without its quotes and `\`; quote is the quote that is
// open at the end ("" if none), escape whether a `\` ends the line, and value
// whether a value whose text is not known, as of $x, is in it.
function lastWord(line) {
  // The `$(`, `(` and backquotes that are open, with the word that each is in
  // (none for a `(`).
  const open = [];
  let at, text, quote, value;
  const begin = (i) => { at = i; text = ""; quote = ""; value = false; };
  begin(0);
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    const next = line[i + 1];
    if (quote === "'") {
      if (c === "'") quote = "";
      else text += c;
    } else if (c === "\\") {
      if (next === undefined) return { word: line.slice(at), text, quote, value, escape: true };
      if (quote && !'"\\$`\r\n'.includes(next)) { text += c; continue; }
      i++;
      if (next !== "\n" && next !== "\r") text += next;
    } else if (c === quote) quote = "";
    else if (!quote && open.at(-1)?.close === c) {
      const { outer } = open.pop();
      if (outer) {
        ({ at, text, quote } = outer);
        value = true;
      } else begin(i + 1);
    } else if ((c === "$" && next === "(") || c === "`") {
      open.push({ close: c === "$" ? ")" : c, outer: { at, text, quote } });
      if (c === "$") i++;
      begin(i + 1);
    } else if (c === "$") {
      value = true;
      if (next !== "{") continue;
      const end = closeOf(line, i + 2, "}");
      if (end < 0) return { word: line.slice(at), text, quote, value, escape: false };
      i = end;
    } else if (quote) text += c;
    else if (c === "'" || c === '"') quote = c;
    else if (/[ \t\r\n;|&<>()]/.test(c)) {
      if (c === "(") open.push({ close: ")", outer: null });
      begin(i + 1);
    } else text += c;
  }
  return { word: line.slice(at), text, quote, value, escape: false };
}

// The text of a name as it is written on the line, in the quote that is open
// ("" if none), so that it stays one word. first: it begins the word.
function escapeName(name, quote = "", first = false) {
  if (quote === "'") return name.replaceAll("'", "'\\''");
  if (quote === '"') return name.replace(/["\\$`]/g, "\\$&");
  const s = name.replace(/[ \t"'\\$`&|;<>()*?[\]{}!]/g, "\\$&");
  return first ? s.replace(/^[~#]/, "\\$&") : s;
}

// The file names that complete the last word of line: [names, word]. A name
// is the word as it is typed with the rest after it, quoted as the word is.
export function completeFile(line) {
  const { word, text, quote, value, escape } = lastWord(line);
  if (value) return [[], word];
  // A `~` alone becomes `~/`, as in bash.
  if (word === "~") return [["~/"], word];
  const slash = text.lastIndexOf("/");
  const dir = text.slice(0, slash + 1);
  const start = text.slice(slash + 1);
  // `~/` at the start is the home; the names keep the `~`, as in bash. In
  // quotes it is not.
  const home = (!windows && process.env.HOME) || homedir();
  const read = word.startsWith("~/") ? home + dir.slice(1) : dir === "" ? "." : dir;
  let entries;
  try {
    entries = readdirSync(read, { withFileTypes: true });
  } catch {
    return [[], word];
  }
  const names = [];
  for (const e of entries) {
    if (!e.name.startsWith(start) || (e.name.startsWith(".") && !start.startsWith("."))) continue;
    // A line cannot have a newline in a word.
    if (/[\r\n]/.test(e.name)) continue;
    const rest = e.name.slice(start.length) + (isFolder(e, read) ? "/" : "");
    if (!escape) names.push(word + escapeName(rest, quote, word === ""));
    // The `\` that is typed takes the next character; in "...", only these.
    else if (rest !== "" && (!quote || '"\\$`'.includes(rest[0]))) names.push(word + rest[0] + escapeName(rest.slice(1), quote));
  }
  return [names.sort(), word];
}

// Also a symbolic link to a folder, as in bash.
function isFolder(entry, dir) {
  if (!entry.isSymbolicLink()) return entry.isDirectory();
  try {
    return statSync(join(dir, entry.name)).isDirectory();
  } catch {
    return false;
  }
}
