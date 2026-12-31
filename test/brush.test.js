// The interactive mode with the real brush addon, its lines piped in.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import { loadBrush } from "../src/brush.js";

const bin = fileURLToPath(new URL("../bin/brushjs.js", import.meta.url));
let skip = false;
try {
  if (!loadBrush().exited) skip = "the brush addon is of an older version";
} catch {
  skip = "no brush addon";
}
if (process.platform === "win32") skip = "the paths are of Unix";

const root = realpathSync(mkdtempSync(join(tmpdir(), "brushjs-test-")));
after(() => rmSync(root, { recursive: true, force: true }));
mkdirSync(join(root, "real", "sub"), { recursive: true });
symlinkSync(join(root, "real", "sub"), join(root, "link"));

function start(...lines) {
  return spawnSync(process.execPath, [bin], {
    cwd: root,
    input: lines.join("\n") + "\n",
    encoding: "utf8",
    timeout: 20000,
    env: { ...process.env, PWD: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") },
  });
}

// Runs brushjs with arguments and stdin, for non-REPL tests.
function spawnScript(...args) {
  const opts = { encoding: "utf8", timeout: 20000, env: { ...process.env, PWD: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") } };
  return spawnSync(process.execPath, [bin, ...args], { cwd: root, ...opts });
}

// The lines that start with "=" of the output, without it.
function run(...lines) {
  const r = start(...lines);
  assert.equal(r.status, 0, r.stderr);
  return [...r.stdout.matchAll(/=(.*)/g)].map((m) => m[1]);
}

test("cd stays for the next lines and for JavaScript", { skip }, () => {
  assert.deepEqual(
    run("cd real", 'echo "=$(pwd)"', "$", 'console.log("=" + process.cwd())', "$", "cd - >/dev/null", 'echo "=$PWD"'),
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
      'console.log("=" + JSON.stringify([brush.get("x"), brush.get("a"), brush.get("m"), brush.get("none")]))',
      'brush.set("y", "world"); brush.set("b", ["p", "q r"]); brush.set("n", { k: 5 }); brush.unset("x")',
      "$", 'echo "=$y ${b[1]} ${n[k]} ${x-unset}"'),
    ['["hello",["1","b c"],{"k":"v"},null]', "world q r 5 unset"],
  );
});

test("export and unset stay, also in process.env", { skip }, () => {
  assert.deepEqual(
    run("export FOO='a b'", 'echo "=$FOO"', "/usr/bin/env | grep ^FOO=", "$", 'console.log("=" + process.env.FOO)', 'process.env.FOO = "js"', "$",
      'echo "=$FOO"', "unset FOO", 'echo "=${FOO-unset}"', "$", 'console.log("=" + ("FOO" in process.env) + Boolean(process.env.PATH))'),
    ["a b", "a b", "a b", "js", "unset", "falsetrue"],
  );
});

test("arrays and array-like strings display differently", { skip }, () => {
  const { stdout } = start("a=(1 'b c')", "s=\"[ '1', 'b c' ]\"", "$", 'brush.get("a")', 'brush.get("s")');
  assert.match(stdout, /\[ '1', 'b c' \]\n"\[ '1', 'b c' \]"\n/);
});

test("the status of a line stays in $?", { skip }, () => {
  assert.deepEqual(run("(exit 3)", 'echo "=$?"', "set -x", "false", "set +x", 'echo "=$?"'), ["3", "0"]);
});

test("exit ends BrushJS with its status", { skip }, () => {
  const r = start("echo =a", "exit 5", "echo =b");
  assert.equal(r.status, 5, r.stderr);
  assert.match(r.stdout, /=a/);
  assert.doesNotMatch(r.stdout, /=b/);
  assert.equal(start("(exit 7)", "exit").status, 7);
});

test("a line that is not complete does not end BrushJS", { skip }, () => {
  assert.deepEqual(run("cat <<E", "echo 'a", "echo b\\", "echo =ok # c"), ["ok"]);
});

test("exit ends BrushJS also through a function, eval and builtin", { skip }, () => {
  assert.equal(start("exit() { builtin exit 6; }", "exit").status, 6);
  assert.equal(start("eval 'exit 8'").status, 8);
  assert.equal(start("echo a | exit 5", "$", "$", "true", "exit").status, 0);
});

test("Ctrl-C stops the line that runs, not BrushJS", { skip, timeout: 20000 }, async () => {
  // In a process group of its own, which gets SIGINT as from a terminal.
  const child = spawn(process.execPath, [bin], {
    cwd: root,
    detached: true,
    env: { ...process.env, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") },
  });
  let out = "";
  let sent = false;
  child.stdout.setEncoding("utf8").on("data", (text) => {
    out += text;
    if (!sent && out.includes("=start")) {
      sent = true;
      setTimeout(() => process.kill(-child.pid, "SIGINT"), 300);
    }
  });
  child.stdin.end('echo =start; sleep 15; echo =slept\necho "=$?"\n');
  const status = await new Promise((resolve) => child.on("close", resolve));
  assert.equal(status, 0);
  assert.deepEqual([...out.matchAll(/=(.*)/g)].map((m) => m[1]), ["start", "130"]);
});

test("the shell runs only what was typed", { skip }, () => {
  const r = start("set -x", "echo hi", "set +x");
  assert.deepEqual(r.stderr.match(/^\++ .*/gm), ["+ echo hi", "+ set +x"]);
  assert.deepEqual(run("compgen -v __brushjs | sed s/^/=/", "declare -F | sed s/^/=/"), []);
});

test("an error or exit in a subshell does not end BrushJS", { skip }, () => {
  assert.deepEqual(run("if; then", ")", "(exit 4)", "x=$(exit 5)", "echo ${none?no}", 'echo "=ok"'), ["ok"]);
});

test("a script by its path runs once, without a message of the REPL", { skip }, () => {
  writeFileSync(join(root, "script.sh"), "#!/bin/sh\necho \"=$1\"\n", { mode: 0o755 });
  const r = start("./script.sh a");
  assert.match(r.stdout, /=a/);
  assert.doesNotMatch(r.stdout + r.stderr, /Invalid REPL keyword/);
});

// Tests for file execution and -e flag (n6: script execution feature)
test("a file runs with brush.start, not REPL", { skip }, () => {
  writeFileSync(join(root, "for.brush"), "for i in 1 2 3; do echo \"=$i\"; done\n");
  const r = spawnScript(join(root, "for.brush"));
  assert.equal(r.status, 0);
  assert.doesNotMatch(r.stdout, /brush\$/);
  assert.doesNotMatch(r.stdout, /\> /);
  assert.match(r.stdout, /=1\n=2\n=3/);
});

test("file with function definition runs correctly", { skip }, () => {
  writeFileSync(join(root, "func.brush"), "myfunc() { echo \"=hello\"; return 42; }\nmyfunc\necho \"=$?\"\n");
  const r = spawnScript(join(root, "func.brush"));
  assert.equal(r.status, 0);
  assert.match(r.stdout, /=hello/);
  assert.match(r.stdout, /=42/);
});

test("file with set -e stops on failure", { skip }, () => {
  writeFileSync(join(root, "sete.brush"), "set -e\nfalse\necho \"=should not reach\"\n");
  const r = spawnScript(join(root, "sete.brush"));
  assert.equal(r.status, 1);
  assert.doesNotMatch(r.stdout, /=should not reach/);
});

test("file exit status is correct", { skip }, () => {
  writeFileSync(join(root, "exit.brush"), "false\n");
  const r = spawnScript(join(root, "exit.brush"));
  assert.equal(r.status, 1);

  writeFileSync(join(root, "exit0.brush"), "true\n");
  const r0 = spawnScript(join(root, "exit0.brush"));
  assert.equal(r0.status, 0);

  writeFileSync(join(root, "exit3.brush"), "exit 3\n");
  const r3 = spawnScript(join(root, "exit3.brush"));
  assert.equal(r3.status, 3);
});

test("$ and .help in file are commands, not mode switches", { skip }, () => {
  writeFileSync(join(root, "dollar.brush"), "$\n");
  const r = spawnScript(join(root, "dollar.brush"));
  assert.match(r.stderr, /command not found/);

  writeFileSync(join(root, "help.brush"), ".help\n");
  const r2 = spawnScript(join(root, "help.brush"));
  assert.match(r2.stderr, /command not found/);
});

test("file arguments are passed via set --", { skip }, () => {
  writeFileSync(join(root, "args.brush"), "echo \"=$1\"\necho \"=$2\"\n");
  const r = spawnScript(join(root, "args.brush"), "one", "two");
  assert.equal(r.status, 0);
  assert.match(r.stdout, /=one/);
  assert.match(r.stdout, /=two/);

  // Also those that look like options of brushjs, or have quotes.
  const r2 = spawnScript(join(root, "args.brush"), "-e", "it's $HOME");
  assert.equal(r2.status, 0, r2.stderr);
  assert.equal(r2.stdout, "=-e\n=it's $HOME\n");
});

// Runs brushjs in a terminal (the pty of Python, as Node.js has none), and
// types each [text, what to wait for before the next one], after first is
// shown. A signal that ended brushjs is at the end of the output.
const TERMINAL = `
import json, os, pty, select, sys, time
steps = json.loads(sys.argv[1])
pid, fd = pty.fork()
if pid == 0:
    os.execvp(sys.argv[3], sys.argv[3:])
out = b""
def wait(text):
    global out
    end = time.time() + 5
    seen = b""
    while time.time() < end and text.encode() not in seen:
        if select.select([fd], [], [], 0.1)[0]:
            try:
                data = os.read(fd, 4096)
            except OSError:
                break
            if not data: # the end, on macOS
                break
            seen += data
            out += data
wait(sys.argv[2])
time.sleep(0.2) # a command that is just starting can miss Ctrl-C
for keys, text in steps:
    os.write(fd, keys.encode())
    wait(text)
    time.sleep(0.2)
end = time.time() + 3
done = (0, 0)
while time.time() < end and not done[0]:
    done = os.waitpid(pid, os.WNOHANG)
    time.sleep(0.05)
if not done[0]:
    os.kill(pid, 9)
sys.stdout.buffer.write(out + (b"" if not done[0] else b"signal %d" % os.WTERMSIG(done[1])))
`;

const terminal = (steps, first, ...args) => terminalAs("dumb", steps, first, ...args);

// In a terminal of the kind TERM: in dumb, Node.js has no line editor, so no Tab.
function terminalAs(TERM, steps, first, ...args) {
  const r = spawnSync("python3", ["-c", TERMINAL, JSON.stringify(steps), first, process.execPath, bin, ...args], {
    cwd: root,
    encoding: "utf8",
    timeout: 50000,
    env: { ...process.env, PWD: root, TERM, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") },
  });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}

test("Ctrl-C at read ends the line, also in a loop, with the status 130", { skip, timeout: 60000 }, () => {
  // The echo of what is typed has no =N or @N: they are in two parts there.
  // The first line shows that the REPL is ready.
  const steps = [
    ["echo =''0\n", "=0"], ["", "$ "],
    ["read -p @''1 v; echo =''late1\n", "@1"], ["ab\x03", "$ "], ["echo =''$?\n", "=130"],
    ["while read -p @''2 v || true; do :; done\n", "@2"], ["\x03", "$ "], ["echo =''$?,2\n", "=130,2"],
    ["(read -p @''3 v); echo =''late3\n", "@3"], ["\x03", "$ "], ["echo =''$?,3\n", "=130,3"],
    ["{ read -p @''4 v; echo =''late4 >&2; } | cat; echo =''late5\n", "@4"], ["\x03", "$ "], ["echo =''$?,4\n", "=130,4"],
    ["read -r v -p@''5; echo =''$?,5,$v\n", "@5"], ["ok\n", "=0,5,ok"],
    ["read -p @''6 -t abc v; echo =''$?,6\n", "=1,6"], ["exit\n", "exit"],
  ];
  const out = terminal(steps, "brush$ ");
  assert.deepEqual(out.match(/[=@](?:late)?\d+(?:,\w+)*/g), ["=0", "@1", "=130", "@2", "=130,2", "@3", "=130,3", "@4", "=130,4", "@5", "=0,5,ok", "=1,6"], out);
});

test("Ctrl-C ends a command that is starting, and the rest of $(...) and of a pipeline", { skip, timeout: 60000 }, () => {
  const steps = [
    ["echo =''0\n", "=0"], ["", "$ "],
    // The signal of kill is there before sleep starts.
    ["kill -INT 0; sleep 9; echo =''late1\n", "$ "], ["echo =''$?,1\n", "=130,1"],
    ["(kill -INT 0; sleep 9; echo =''late2); echo =''late2\n", "$ "], ["echo =''$?,2\n", "=130,2"],
    ["x=$(echo @''3 >&2; sleep 9; echo =''late3 >&2); echo =''late3\n", "@3"], ["\x03", "$ "], ["echo =''$?,3\n", "=130,3"],
    ["{ echo @''4 >&2; sleep 9; echo =''late4 >&2; } | cat; echo =''late4\n", "@4"], ["\x03", "$ "], ["echo =''$?,4\n", "=130,4"],
    // What runs in the background is not ended, and there is no error of it.
    ["{ sleep 1; echo =''5 >&2; } | cat & echo @''5; sleep 9; echo =''late5\n", "@5"], ["\x03", "=5"], ["echo =''$?,5\n", "=130,5"],
    ["exit\n", "exit"],
  ];
  const out = terminal(steps, "brush$ ");
  assert.deepEqual(out.match(/[=@](?:late)?\d+(?:,\w+)*/g), ["=0", "=130,1", "=130,2", "@3", "=130,3", "@4", "=130,4", "@5", "=5", "=130,5"], out);
  assert.doesNotMatch(out, /panick|error/, out);
});

test("Ctrl-C ends a <(...) in another one, also when its command is only starting", { skip, timeout: 60000 }, () => {
  const steps = [["echo =''0\n", "=0"], ["", "$ "]];
  const wanted = ["=0"];
  // The signal of kill is there before sleep starts.
  ["kill -INT 0; sleep 9", "kill -INT 0; sleep 9 | cat", "x=$(kill -INT 0; sleep 9)"].forEach((inner, i) => {
    steps.push([`read v < <(read w < <(${inner}); echo =''late >&2); echo =''late${i}\n`, "$ "], [`echo =''$?,${i}\n`, `=130,${i}`]);
    wanted.push(`=130,${i}`);
  });
  const out = terminal([...steps, ["exit\n", "exit"]], "brush$ ");
  assert.deepEqual(out.match(/=(?:late)?\d*(?:,\d+)?(?=\r)/g), wanted, out);
  assert.doesNotMatch(out, /does not stop|panick|error/, out);
});

test("Ctrl-C at a wait for what a line before has started ends the line", { skip, timeout: 60000 }, () => {
  const steps = [
    ["echo =''0\n", "=0"], ["", "$ "], ["sleep 5 &\n", "$ "],
    ["echo @''1; wait; echo =''late1\n", "@1"], ["\x03", "$ "], ["echo =''$?,1\n", "=130,1"], ["exit\n", "exit"],
  ];
  const out = terminal(steps, "brush$ ");
  assert.deepEqual(out.match(/[=@](?:late)?\d+(?:,\w+)*/g), ["=0", "@1", "=130,1"], out);
});

test("a command in $(...), a pipeline or the background that ends itself by SIGINT is no Ctrl-C", { skip }, () => {
  writeFileSync(join(root, "self.brush"), `int() { sh -c 'kill -INT $$'; }
sh -c 'kill -INT $$' | cat; echo "1 \${PIPESTATUS[*]}"
x=$(int; echo "2 $?"); echo "$x"
int | cat; echo "3 \${PIPESTATUS[*]}"
{ int; echo "4 $?"; } | cat
int & wait; echo "5 $?"
int & wait %1; echo "6 $?"
{ int; echo "7 $?"; } & wait
`);
  const r = spawnSync(process.execPath, [bin, join(root, "self.brush")], {
    cwd: root, encoding: "utf8", timeout: 20000,
    env: { ...process.env, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") },
  });
  assert.equal(r.stdout, "1 130 0\n2 130\n3 130 0\n4 130\n5 0\n6 130\n7 130\n", r.stderr);
});

test("the built-in commands, which the addon runs in its own, are as those of brush", { skip }, () => {
  writeFileSync(join(root, "builtins.brush"), `export X=$(echo "a  b") Y="c d"; echo "$X|$Y"
f() { local v=$1 w=$(echo "x  y"); echo "$v|$w"; return 3; }; f k; echo $?
readonly RO=1; declare RO=2; echo $?
builtin echo one; command echo two; type -t echo; (exit 4); echo $?
enable -n test; type -t test; enable test; type -t test
exit 5
`);
  const r = spawnSync(process.execPath, [bin, join(root, "builtins.brush")], {
    cwd: root, encoding: "utf8", timeout: 20000,
    env: { ...process.env, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") },
  });
  assert.equal(r.stdout, "a  b|c d\nk|x  y\n3\n1\none\ntwo\nbuiltin\n4\nfile\nbuiltin\n", r.stderr);
  assert.match(r.stderr, /declare: /);
  assert.doesNotMatch(r.stderr, /declare: declare:/);
  assert.equal(r.status, 5);
});

test("a built-in command reads from <(...), and what is in the background runs meanwhile", { skip, timeout: 60000 }, () => {
  writeFileSync(join(root, "substitution.brush"), `mapfile -t a < <(printf "a\\nb\\n"); echo "1 \${#a[@]}"
while read v; do echo "2 $v"; done < <(node -e 'console.log("a\\nb")')
source <(echo 'echo 3')
(echo bg >bg.txt) & read v < <(sleep 1; cat bg.txt); echo "4 $v"
`);
  const r = spawnSync(process.execPath, [bin, join(root, "substitution.brush")], {
    cwd: root, encoding: "utf8", timeout: 20000,
    env: { ...process.env, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") },
  });
  assert.equal(r.stdout, "1 2\n2 a\n2 b\n3\n4 bg\n", r.stderr);
  assert.equal(r.status, 0);
});

test("functions and eval in one another, 500 deep, do not end the process", { skip, timeout: 60000 }, () => {
  writeFileSync(join(root, "deep.brush"), `f() { [ $1 = 0 ] || f $(($1 - 1)); }; f 500; echo "f $?"
g() { [ $1 = 0 ] || eval "g $(($1 - 1))"; }; g 500; echo "g $?"
x=$(f 500; echo "in $?"); echo "$x"
`);
  const r = spawnSync(process.execPath, [bin, join(root, "deep.brush")], {
    cwd: root, encoding: "utf8", timeout: 40000,
    env: { ...process.env, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") },
  });
  assert.equal(r.stdout, "f 0\ng 0\nin 0\n", r.stderr);
  assert.equal(r.status, 0);
});

test("an error of the syntax in eval or a sourced file does not end the script, but exit does", { skip }, () => {
  writeFileSync(join(root, "bad.sh"), "(\n");
  writeFileSync(join(root, "syntax.brush"), `eval "("; echo "1 $?"
. ./bad.sh; echo "2 $?"
eval 'eval "if"; echo "3 $?"'
eval 'eval "("; exit 5'
echo not-here
`);
  const r = spawnSync(process.execPath, [bin, join(root, "syntax.brush")], {
    cwd: root, encoding: "utf8", timeout: 20000,
    env: { ...process.env, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") },
  });
  assert.equal(r.stdout, "1 2\n2 2\n3 2\n", r.stderr);
  assert.equal(r.status, 5);
});

test("Ctrl-C ends a script file by SIGINT", { skip, timeout: 60000 }, () => {
  for (const line of ["read v", "sleep 5", "while :; do :; done", "(read v)", "read v < <(sleep 5)", "mapfile v < <(sleep 5)", `read v < <(exec sh -c "trap : INT; sleep 5; sleep 5")`]) {
    writeFileSync(join(root, "int.brush"), `echo @1\n${line}\necho =late\n`);
    const out = terminal([["\x03", "=late"]], "@1", join(root, "int.brush"));
    assert.match(out, /signal 2$/, line);
    assert.doesNotMatch(out, /=late/, line);
  }
});

test("Ctrl-C in a built-in command that waits stops the redirection after it", { skip, timeout: 60000 }, () => {
  const kept = join(root, "kept.txt");
  for (const line of ["read v < <(sleep 5)", "mapfile v < <(sleep 5)", "sleep 5 & wait"]) {
    writeFileSync(kept, "kept\n");
    writeFileSync(join(root, "int.brush"), `echo @1\n${line}; echo late >'${kept}'\n`);
    const out = terminal([["\x03", "=late"]], "@1", join(root, "int.brush"));
    assert.match(out, /signal 2$/, line);
    assert.equal(readFileSync(kept, "utf8"), "kept\n", line);
  }
});

test("read leaves the rest of the standard input to the next commands", { skip }, () => {
  const script = join(root, "stdin.brush");
  const env = { ...process.env, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") };
  const output = (text) => {
    writeFileSync(script, text + "\n");
    return spawnSync(process.execPath, [bin, script], { cwd: root, input: "l1\nl2\nl3\n", encoding: "utf8", timeout: 20000, env }).stdout;
  };
  assert.equal(output('read v; echo "=$v"; cat'), "=l1\nl2\nl3\n");
  assert.equal(output('read -n 1 v; echo "=$v"; read w; echo "=$w"; cat'), "=l\n=1\nl2\nl3\n");
  assert.equal(output('(read v; echo "=$v"); cat'), "=l1\nl2\nl3\n");
});

test("exec replaces the standard input, and can put it back", { skip }, () => {
  writeFileSync(join(root, "exec.txt"), "file\n");
  writeFileSync(join(root, "exec.brush"), "exec 3<&0 <exec.txt; cat; exec <&3; cat\n");
  const env = { ...process.env, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") };
  const r = spawnSync(process.execPath, [bin, join(root, "exec.brush")], { cwd: root, input: "l1\n", encoding: "utf8", timeout: 20000, env });
  assert.equal(r.stdout, "file\nl1\n", r.stderr);
});

test("-e runs JavaScript code", { skip }, () => {
  const r = spawnScript("-e", "1 + 1");
  assert.equal(r.status, 0);
  assert.doesNotMatch(r.stdout, /2/);  // -e does not display result

  const r2 = spawnScript("-e", "if (true) { console.log('ok'); }");
  assert.equal(r2.status, 0);
  assert.match(r2.stdout, /ok/);  // console.log output is expected

  const r3 = spawnScript("-e", "throw new Error('boom')");
  assert.equal(r3.status, 1);
  assert.match(r3.stderr, /\[eval\]:1\n[^]*boom/); // with the line

  // -e '' is like Node.js: silently exit 0, no REPL.
  const r4 = spawnScript("-e", "");
  assert.equal(r4.status, 0);
  assert.equal(r4.stdout, "");
  assert.equal(r4.stderr, "");
});

test("-e with setTimeout and Promise.reject", { skip }, () => {
  const r = spawnScript("-e", "setTimeout(() => { process.exit(42); }, 10);");
  assert.equal(r.status, 42);

  const r2 = spawnScript("-e", "Promise.reject(new Error('async fail'));");
  assert.equal(r2.status, 1);
  assert.match(r2.stderr, /async fail/);
});

test("-e with require and brush", { skip }, () => {
  const r = spawnScript("-e", "require('fs'); brush.set('x', 'hello'); console.log(brush.get('x'));");
  assert.equal(r.status, 0);
  assert.match(r.stdout, /hello/);
});

test("-e and file together shows usage", { skip }, () => {
  writeFileSync(join(root, "file.brush"), "echo hi\n");
  const r = spawnScript("-e", "1", join(root, "file.brush"));
  assert.equal(r.status, 2);
  assert.match(r.stderr, /usage/);
});

test("--version and -v show the version of package.json", () => {
  const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  for (const option of ["--version", "-v"]) {
    const r = spawnScript(option);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, `brushjs ${version}\n`);
  }
});

test("nonexistent file shows error", { skip }, () => {
  const r = spawnScript("/tmp/does-not-exist.brush");
  assert.equal(r.status, 2);
  assert.match(r.stderr, /does-not-exist.brush/);
});

test(".help and .exit are commands in both modes, and only that", { skip }, () => {
  for (const mode of [[], ["$"]]) {
    const r = start(...mode, ".help", ".exit", ...(mode.length ? ["$"] : []), "echo =late");
    assert.equal(r.status, 0);
    assert.equal(r.stderr, "");
    assert.match(r.stdout, /\.exit +Exit the REPL/);
    assert.doesNotMatch(r.stdout, /=late|not found/);
  }
});

test("a number that starts with a dot is JavaScript", { skip }, () => {
  assert.match(start("$", ".5 + 1").stdout, /1\.5/);
});

test("without the addon, it says where it looked, and names the one of another OS", () => {
  const app = join(root, "app");
  for (const name of ["bin", "src", "lib", "package.json"]) cpSync(fileURLToPath(new URL(`../${name}`, import.meta.url)), join(app, name), { recursive: true });
  const env = { ...process.env, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") };
  const run = () => spawnSync(process.execPath, [join(app, "bin", "brushjs.js")], { cwd: root, input: "1 + 1\n", encoding: "utf8", timeout: 20000, env });
  const alone = run();
  assert.equal(alone.status, 0);
  assert.ok(alone.stderr.includes(`${process.platform}-${process.arch} in ${app}`), alone.stderr);
  assert.doesNotMatch(alone.stderr, /another OS/);
  mkdirSync(join(app, "node_modules", "@shima3", "shljs-brush-other-os"), { recursive: true });
  assert.match(run().stderr, /another OS \(other-os\)/);
});

test("Tab completes files and commands in brush mode, and does not end BrushJS at a dot", { skip, timeout: 60000 }, () => {
  mkdirSync(join(root, "tab dir"));
  writeFileSync(join(root, "tab dir", "file.txt"), "=in file\n");
  const steps = [
    ["cat tab\t", "tab\\ dir/"], ["file.t\t", "file.txt"], ["\n", "=in file"],
    ["mapfi\t", "mapfile"], [" -t v < /dev/null; echo =''$?\n", "=0"],
    ["cat none.x\t", "none.x"], ["\x15echo =''alive\n", "=alive"],
    ["$\n", "> "], ["tabObject = { before: 1 }\n", " }\r\n"],
    ["tabObject.bef\t", "tabObject.before"], [" + 41\n", "42"],
    // What is before the dot is not there: no names.
    ["tabNone.x\t", "tabNone.x"], ["\x15'=ali' + 've2'\n", "=alive2"],
    ["$\n", "$ "], [".exi\t", ".exit"], ["\n", "exit"],
  ];
  const out = terminalAs("xterm", steps, "brush$ ");
  // The REPL shows the results of JavaScript in color.
  for (const shown of [/=in file\r/, /=0\r/, /=alive\r/, /42(\x1b\[39m)?\r\n/, /=alive2/]) assert.match(out, shown);
});

test("the greeting shows the version of the addon", { skip, timeout: 60000 }, () => {
  const out = terminal([["exit\n", "exit"]], "brush$ ");
  assert.match(out, /Welcome to BrushJS \S+ \(Node\.js v[\d.]+, brush addon \d+\.\d+\.\d+( \(local build\))?\)\./);
});
