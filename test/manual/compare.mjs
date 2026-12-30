// Runs each line of compare.txt in two versions of BrushJS, and shows where
// the output, the errors or the status differ. README.md, in this folder, says
// how to use it. Linux, macOS and Windows.
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const here = import.meta.dirname;
const [old, now = join(here, "..", "..")] = process.argv.slice(2);
if (!old) {
  console.error("usage: node compare.mjs OLD [NEW] (folders of BrushJS)");
  process.exit(2);
}
const cases = readFileSync(join(here, "compare.txt"), "utf8").split(/\r?\n/).filter(Boolean);
const root = mkdtempSync(join(tmpdir(), "brushjs-compare-"));
const remove = () => rmSync(root, { recursive: true, force: true, maxRetries: 5 });

// Each version runs in a folder of the same name, as messages can have paths.
function run(version, dir, i) {
  const home = join(root, version, String(i), "home");
  mkdirSync(home, { recursive: true });
  const file = join(home, "case.brush");
  writeFileSync(file, cases[i] + '\necho "=> $?"\n');
  const env = { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: home, XDG_STATE_HOME: home };
  return new Promise((done) => {
    const p = spawn(process.execPath, [join(resolve(dir), "bin", "brushjs.js"), file], { cwd: home, env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "", late = false;
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    const timer = setTimeout(() => { late = true; p.kill("SIGKILL"); }, 10000);
    // Not "close": a program left behind can keep the pipes open.
    p.on("exit", (code, signal) => setTimeout(() => {
      clearTimeout(timer);
      p.stdout.destroy();
      p.stderr.destroy();
      const plain = (s) => s.replaceAll(join(root, version), "ROOT");
      done(JSON.stringify([plain(out), plain(err), late ? "no end in 10 seconds" : code ?? signal]));
    }, 100));
  });
}

const [a, b] = await Promise.all([run("a", old, 0), run("b", now, 0)]);
for (const r of [a, b]) {
  if (r.includes("=> ")) continue;
  console.error("BrushJS does not run: " + r);
  remove();
  process.exit(2);
}

let next = 0, different = 0;
await Promise.all(Array.from({ length: 4 }, async () => {
  while (next < cases.length) {
    const i = next++;
    const [x, y] = await Promise.all([run("a", old, i), run("b", now, i)]);
    if (x === y) continue;
    different++;
    console.log(`${cases[i]}\n    old ${x}\n    new ${y}`);
  }
}));
remove();
console.log(`${cases.length} lines, ${different} different`);
process.exit(different ? 1 : 0);
