# BrushJS

A Node.js REPL with a brush (bash-compatible) mode. Run bash commands from a persistent shell while also working with JavaScript in the same process.

It started as a stripped-down version of [ShlJS](https://github.com/shima3/shljs): remove the shell-command-line syntax (the `$ ` prefix, `function$`, `>$` data streams) and keep brush mode + JavaScript mode.

## Try it in a browser

You can try BrushJS without installing anything on your machine: [unkernel](https://github.com/pithings/unkernel) runs Linux in a browser. Open [Debian on unkernel.dev](https://unkernel.dev/?distro=debian) (not Alpine, as the brush addon needs glibc), and type this in its Terminal:

```bash
sudo apt update && sudo apt install -y git
npm install -g --prefix ~/.local github:shima3/brushjs
brushjs
```

The first `npm` also installs Node.js. All of it takes a few minutes. BrushJS then works on the files of that Linux, not on those of your machine.

`npx unkernel --distro debian` does the same in a terminal, with Node.js. What you install there is gone when it ends, unless you add `--data FILE`.

## Installation

BrushJS is not on npm yet. Install it from GitHub, with Node.js 22.15 or later and git:

```bash
npm install -g github:shima3/brushjs
```

The same command updates it later. It also installs the brush addon (`@shima3/shljs-brush`, from npm), which provides the bash-compatible shell, on macOS (arm64), Linux (x64 and arm64, glibc 2.35 or later) and Windows (x64). On other machines, see [Building from source](#building-from-source).

Without the addon, BrushJS runs in JavaScript mode only. With the addon, a line is sent to brush (bash) by default.

### On Windows

If PowerShell says that running scripts is disabled, type `npm.cmd` and `brushjs.cmd` in place of `npm` and `brushjs`.

Windows has no `ls`, `cat` or `grep`. [Git for Windows](https://gitforwindows.org/) brings them, in a folder that is usually not in `PATH`. Add it at the prompt of BrushJS (`brush$ `), not in PowerShell:

```bash
export PATH="$PATH;C:/Program Files/Git/usr/bin"
```

This lasts until BrushJS ends. To have it each time, copy the standard rc file as [the rc file](#the-rc-file) says, and add this line of JavaScript:

```js
process.env.PATH += ";C:/Program Files/Git/usr/bin";
```

`dir` and the other commands of `cmd` itself run with `cmd /c dir`.

## Quick start

```bash
$ brushjs
Welcome to BrushJS 0.0.1 (Node.js v22.15.0).
Mode: brush (bash). A line of $ switches the mode.
brush$ pwd
/home/user
brush$ $
> const x = 42;
> x
42
> $
brush$ echo Hello from bash!
Hello from bash!
```

### Commands

| Command | Description |
|---------|-------------|
| `brushjs` | Start the interactive REPL |
| `brushjs --version` or `-v` | Print the version |
| `brushjs --help` or `-h` | Show usage |
| `brushjs file [arg ...]` | Execute a script file (bash/brush mode) and exit |
| `brushjs -e 'code'` | Execute JavaScript code and exit |

Arguments after the file become `$1`, `$2`, etc. Exit status matches bash.

The `-e` flag does not display the result (like Node.js's `-e`). Use `console.log()` for output. An empty string (`-e ''`) exits silently.

### Modes

The REPL has two modes, switched with `$`:

- **Brush mode** (prompt `brush$ `): Lines are sent to the brush shell. `pwd`, `ls`, `cd`, `echo`, etc. work as expected. Shell state (variables, working directory, functions) persists between lines. `export` and `unset` also change `process.env`. `exit [status]` ends BrushJS. (Both need version 0.1.1 or later of the addon: with 0.1.0, an `export` ends with its line and `exit` does nothing.) Ctrl-C stops the command that runs. A loop of only shell built-ins, such as `while :; do :; done`, cannot be stopped; a second Ctrl-C then ends BrushJS.

- **JavaScript mode** (prompt `> `): Lines are evaluated as JavaScript. All Node.js globals are available. Top-level declarations (`const`, `let`, `function`, `import`) persist between lines.

In both modes:
- Line history (↑/↓) is saved and restored between sessions
- Tab completes: in brush mode, names of commands (those of the shell, its functions, and those in `PATH`) and of files; in JavaScript mode, names of JavaScript, as in Node.js. It does not complete names of variables (`$HO`) in brush mode
- An rc file is run on startup (see below)

### The rc file

When the REPL starts, it runs `~/.config/brushjs/rc.brushjs` (or `$XDG_CONFIG_HOME/brushjs/rc.brushjs`) as JavaScript. Without that file, it runs the standard one, [`lib/rc.brushjs`](lib/rc.brushjs), which shows the versions of BrushJS, Node.js and the brush addon, and the mode. Copy the standard one there to change the greeting.

Besides the Node.js globals and `require`, an rc file can use:

| Name | Description |
|------|-------------|
| `brushjs.version` | The version of BrushJS |
| `brushjs.addonVersion` | The version of the brush addon, or `null` without it. One built in the clone has ` (local build)` after it |
| `brushjs.mode` | The current mode: `"brush"` or `"js"` (`"sh"` after `$` without the addon) |

### The brush object

With the addon, the `brush` global lets you read and write bash variables without leaving JavaScript:

```
brush$ x=hello
brush$ $
> brush.get("x")
'hello'
> brush.set("y", "world")
> $
brush$ echo $y
world
```

Available methods:

| Method | Description |
|--------|-------------|
| `brush.get(name)` | Get a variable value: a string, an array, or an object for an associative array (`undefined` when unset) |
| `brush.set(name, value)` | Set a variable value (for an exported variable, use `process.env`) |
| `brush.unset(name)` | Unset a variable |
| `brush.names()` | List the shell's own command names: aliases, functions, built-ins and reserved words |
| `brush.cwd()` | Get the shell's working directory |
| `brush.interrupt()` | Send SIGINT to the current command |

### Building from source

To develop BrushJS, clone and build the brush addon:

```bash
git clone https://github.com/shima3/brushjs.git
cd brushjs
npm install
npm run build-brush
node bin/brushjs.js
```

The addon (`brush/`) is written in Rust using [brush](https://github.com/reubeno/brush), a bash-compatible shell. Building requires [cargo](https://rustup.rs/).

To install the command `brushjs` from the clone, or to install it again after a `git pull`:

```bash
sh bin/setup.sh
```

The command is a copy with the addon from npm, not a link to the clone. The script also removes a built addon in `brush/target/release/` that is older than the source in `brush/`, as BrushJS in the clone would go on using it. When you may not write to npm's global folder, the script says to run it with `sudo`. On Windows, run it in Git Bash.

### Tests

```bash
npm test
npm run coverage
```

`npm run coverage` runs the tests of `npm test`, and shows for each file of `bin/`, `src/` and `lib/` the percentage of lines, branches and functions that they run, and the lines that no test ran. It uses the coverage of Node.js itself, and counts the `brushjs` processes that the tests start too. It does not measure the addon (Rust). The test without the addon runs a copy of BrushJS in another folder, so the lines that only it runs count as not run. There is no lower limit, and CI does not run it: it shows where tests could be added.

The numbers differ from machine to machine: many tests are skipped on Windows and without the addon, and the lines that only they run count as not run. The lines for another OS count as not run too.

## How it works

BrushJS embeds the brush shell (Rust/binary addon) in a Node.js process. Each line typed in brush mode is sent to the same shell instance, preserving state between calls. JavaScript runs in the main thread via Node.js's REPL, sharing the same process.

This is different from ShlJS's approach (`bashroom`), which spawns a new bash process per command.

## Comparison with ShlJS

| Feature | ShlJS | BrushJS |
|---------|-------|---------|
| Shell command syntax (`$ `) | Yes | No |
| JavaScript mode | Yes | Yes |
| Brush (bash) mode | Yes (`$ brushroom`) | Yes (default mode) |
| Data streams (`>$`) | Yes | No |
| Command functions (`function$`) | Yes | No |
| Piped commands (`ls \| upper`) | Yes | No |
| File execution (`shljs script.shljs`) | Yes | No |
| rc file | Yes | Yes |
| History | Yes | Yes |

## License

MIT. The brush addon uses the brush shell (MIT) and various Rust crates (see `brush/THIRD-PARTY.md`).
