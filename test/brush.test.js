// The interactive mode with the real brush addon, its lines piped in.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import { loadBrush } from "../src/brush.js";

const bin = fileURLToPath(new URL("../bin/brushjs.js", import.meta.url));
let skip = false;
try {
  loadBrush();
} catch {
  skip = "no brush addon";
}
if (process.platform === "win32") skip = "the paths are of Unix";

const root = realpathSync(mkdtempSync(join(tmpdir(), "brushjs-test-")));
after(() => rmSync(root, { recursive: true, force: true }));
mkdirSync(join(root, "real", "sub"), { recursive: true });
symlinkSync(join(root, "real", "sub"), join(root, "link"));

// The lines that start with "=" of the output, without it.
function run(...lines) {
  const r = spawnSync(process.execPath, [bin], {
    cwd: root,
    input: lines.join("\n") + "\n",
    encoding: "utf8",
    timeout: 20000,
    env: { ...process.env, PWD: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") },
  });
  assert.equal(r.status, 0, r.stderr);
  return [...r.stdout.matchAll(/=(.*)/g)].map((m) => m[1]);
}

test("cd stays for the next lines and for JavaScript", { skip }, () => {
  assert.deepEqual(
    run("cd real", 'echo "=$(pwd)"', "$", '"=" + process.cwd()', "$", "cd - >/dev/null", 'echo "=$PWD"'),
    [join(root, "real"), join(root, "real"), root],
  );
});

test("cd to a symbolic link keeps its name", { skip }, () => {
  assert.deepEqual(run("cd link", 'echo "=$PWD"', "cd ..", 'echo "=$PWD"'), [join(root, "link"), root]);
});

test("process.chdir moves the shell", { skip }, () => {
  assert.deepEqual(run("$", 'process.chdir("real")', "$", 'echo "=$PWD"', "/bin/pwd | sed s/^/=/"), [join(root, "real"), join(root, "real")]);
});

test("cd works from a removed directory", { skip }, () => {
  assert.deepEqual(run("mkdir gone", "cd gone", 'rmdir "$PWD"', `cd ${root}`, 'echo "=$PWD"'), [root]);
});

test("the brush global reads and writes variables", { skip }, () => {
  assert.deepEqual(
    run("x=hello", "a=(1 'b c')", "declare -A m=([k]=v)", "$",
      '"=" + JSON.stringify([brush.get("x"), brush.get("a"), brush.get("m"), brush.get("none")])',
      'brush.set("y", "world"); brush.set("b", ["p", "q r"]); brush.set("n", { k: 5 }); brush.unset("x")',
      "$", 'echo "=$y ${b[1]} ${n[k]} ${x-unset}"'),
    ['["hello",["1","b c"],{"k":"v"},null]', "world q r 5 unset"],
  );
});
