// The names that Tab gives in brush mode. Most cases are those of
// test/complete.test.js of ShlJS (shima3/shljs).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import { loadBrush } from "../src/brush.js";
import { completeBrush, completeFile } from "../src/complete.js";

const bin = fileURLToPath(new URL("../bin/brushjs.js", import.meta.url));
const windows = process.platform === "win32";
let brush = null;
try {
  brush = loadBrush();
} catch {}
const skip = brush?.commandWord ? false : "no brush addon, or an older one";

const base = realpathSync.native(mkdtempSync(join(tmpdir(), "brushjs-complete-")));
after(() => rmSync(base, { recursive: true, force: true }));

// Runs f with the working directory at a new folder that has these files (a
// folder with a / at the end).
let count = 0;
function inFolder(files, f) {
  const dir = join(base, `d${count++}`);
  mkdirSync(dir);
  for (const name of files) {
    if (name.endsWith("/")) mkdirSync(join(dir, name));
    else writeFileSync(join(dir, name), "", { mode: 0o755 });
  }
  const cwd = process.cwd();
  process.chdir(dir);
  try {
    return f(dir);
  } finally {
    process.chdir(cwd);
  }
}

test("a name of a file with a blank stays one word", () => {
  inFolder(["my file.txt", "my dir/", "my dir/in it", "it's", ".hidden"], () => {
    const cases = [
      ["cat my", ["my\\ dir/", "my\\ file.txt"], "my"],
      ["cat my\\ f", ["my\\ file.txt"], "my\\ f"],
      ["cat my\\", ["my\\ dir/", "my\\ file.txt"], "my\\"],
      ['cat "my f', ['"my file.txt'], '"my f'],
      ["cat 'my f", ["'my file.txt"], "'my f"],
      ['cat "my "f', ['"my "file.txt'], '"my "f'],
      ["cat my\\ dir/i", ["my\\ dir/in\\ it"], "my\\ dir/i"],
      ["cat i", ["it\\'s"], "i"],
      ["cat 'i", ["'it'\\''s"], "'i"],
      ["cat .h", [".hidden"], ".h"],
      ["cat 'a b' i", ["it\\'s"], "i"],
      ["cat <i", ["it\\'s"], "i"],
      ["ls;cat i", ["it\\'s"], "i"],
      ["cat none", [], "none"],
      ["cat none/i", [], "none/i"],
    ];
    for (const [line, names, word] of cases) assert.deepEqual(completeFile(line), [names, word], line);
  });
});

test("the last word is found in and after $( ), ` ` and ${ }", () => {
  inFolder(["my file.txt"], () => {
    for (const line of ["cat my", "echo $(cat my", 'echo "$(cat my', "echo `cat my", "(cat my", 'echo "$(ls "a b")" my', "echo ${x:-a b} my", "(ls) ; cat my"]) {
      assert.deepEqual(completeFile(line), [["my\\ file.txt"], "my"], line);
    }
    // Words with a value, which is not known here.
    for (const line of ["cat $HOME/my", "cat ${x}my", "cat $(pwd)my", 'cat "$x/my', "cat ${x:-my", "echo $m"]) {
      assert.deepEqual(completeFile(line)[0], [], line);
    }
  });
});

test("~/ is the home, but not in quotes", { skip: windows && "the home is not of HOME" }, () => {
  inFolder(["~a", "#b", "home/", "home/doc/"], (dir) => {
    const home = process.env.HOME;
    process.env.HOME = join(dir, "home");
    try {
      assert.deepEqual(completeFile("cd ~"), [["~/"], "~"]);
      assert.deepEqual(completeFile("cd ~/d"), [["~/doc/"], "~/d"]);
      assert.deepEqual(completeFile('cd "~/d'), [[], '"~/d']);
      assert.deepEqual(completeFile("cat "), [["\\#b", "\\~a", "home/"], ""]);
    } finally {
      if (home === undefined) delete process.env.HOME;
      else process.env.HOME = home;
    }
  });
});

test("a link to a folder ends in /, and a name with a newline is not given", { skip: windows && "no such names on Windows" }, () => {
  inFolder(["dir/", "new\nline", "news"], () => {
    symlinkSync("dir", "link");
    symlinkSync("none", "lost");
    assert.deepEqual(completeFile("cd l"), [["link/", "lost"], "l"]);
    assert.deepEqual(completeFile("cat new"), [["news"], "new"]);
  });
});

test("a command is completed where one is written, else a file", { skip: skip || (windows && "the commands are of Unix") }, async () => {
  const line = await brush.start("tabq_f() { :; }", process.cwd(), Object.entries(process.env), [], [false, false, false]);
  await line.done;
  inFolder(["bin/", "bin/tabq-run", "bin/tabq run", "tabq-text"], (dir) => {
    const path = process.env.PATH;
    process.env.PATH = [join(dir, "bin"), path].join(delimiter);
    try {
      assert.deepEqual(completeBrush(brush, "tabq"), [["tabq-run", "tabq\\ run", "tabq_f"], "tabq"]);
      assert.deepEqual(completeBrush(brush, "ls | tabq-"), [["tabq-run"], "tabq-"]);
      assert.deepEqual(completeBrush(brush, "ls tabq"), [["tabq-text"], "tabq"]);
      assert.deepEqual(completeBrush(brush, "mapfi"), [["mapfile"], "mapfi"]);
      // While a line runs, and with an older addon.
      assert.deepEqual(completeBrush(brush, "tabq", true), [["tabq-run", "tabq\\ run"], "tabq"]);
      assert.deepEqual(completeBrush({}, "tabq"), [["tabq-text"], "tabq"]);
    } finally {
      process.env.PATH = path;
    }
  });
});

// Each name, completed without quotes and in both, is one argument again.
test("what Tab gives is one argument in brush", { skip }, () => {
  const names = ["a1 b c", "b2$HOME", "c3`x`", "d4'q", "e5&;", "f6(a)[b]{c,d}", "g7!~#", "h8${x}", "i9　日本 語", ...(windows ? [] : ['j"q"', "k\\a\\", "l*?", "m<a>|b", "n\tt"])];
  inFolder(names, (dir) => {
    writeFileSync(join(base, "show.mjs"), "console.log(`ARGS ${JSON.stringify(process.argv.slice(2))}`);\n");
    const words = names.flatMap((name) => ["", '"', "'"].map((quote) => {
      const [found] = completeFile(`cat ${quote}${name[0]}`);
      assert.equal(found.length, 1, `${quote}${name[0]}`);
      return found[0] + quote;
    }));
    const env = { ...process.env, XDG_CONFIG_HOME: join(base, "config"), XDG_STATE_HOME: join(base, "state") };
    const r = spawnSync(process.execPath, [bin], { cwd: dir, env, encoding: "utf8", input: `node ../show.mjs ${words.join(" ")}\n`, timeout: 20000 });
    const args = /ARGS (.*)/.exec(r.stdout);
    assert.ok(args, r.stdout + r.stderr);
    assert.deepEqual(JSON.parse(args[1]), names.flatMap((n) => [n, n, n]));
  });
});
