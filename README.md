# brushjs

A Node.js REPL with a brush (bash-compatible) mode. Run bash commands from a persistent shell while also working with JavaScript in the same process.

It started as a stripped-down version of [ShlJS](https://github.com/shima3/shljs): remove the shell-command-line syntax (the `$ ` prefix, `function$`, `>$` data streams) and keep brush mode + JavaScript mode.

## Installation

```bash
npm install -g brushjs
```

This installs the Node.js REPL. The brush addon (`@shima3/shljs-brush`) is an optional dependency that provides the bash-compatible shell:

```bash
npm install -g @shima3/shljs-brush
```

Without the addon, brushjs runs in JavaScript mode only. With the addon, a line is sent to brush (bash) by default.

## Quick start

```bash
$ brushjs
Welcome to brushjs 0.0.1 (Node.js v22.15.0).
Mode: brush (bash). A line of $ switches the mode.
brush$ pwd
/home/user
brush$ $
> const x = 42;
undefined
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

### Modes

The REPL has two modes, switched with `$`:

- **Brush mode** (prompt `brush$ `): Lines are sent to the brush shell. `pwd`, `ls`, `cd`, `echo`, etc. work as expected. Shell state (variables, working directory, functions) persists between lines. `export` and `unset` also change `process.env`. `exit [status]` ends brushjs. (With version 0.1.0 of the addon, an `export` ends with its line and `exit` does nothing; build the addon from source for both.) Ctrl-C stops the command that runs. A loop of only shell built-ins, such as `while :; do :; done`, cannot be stopped; a second Ctrl-C then ends brushjs.

- **JavaScript mode** (prompt `> `): Lines are evaluated as JavaScript. All Node.js globals are available. Top-level declarations (`const`, `let`, `function`, `import`) persist between lines.

In both modes:
- Line history (↑/↓) is saved and restored between sessions
- An rc file is run on startup (see below)

### The rc file

When the REPL starts, it runs `~/.config/brushjs/rc.brushjs` (or `$XDG_CONFIG_HOME/brushjs/rc.brushjs`) as JavaScript. Without that file, it runs the standard one, [`lib/rc.brushjs`](lib/rc.brushjs), which shows the version and the mode. Copy the standard one there to change the greeting.

Besides the Node.js globals and `require`, an rc file can use:

| Name | Description |
|------|-------------|
| `brushjs.version` | The version of brushjs |
| `brushjs.mode` | The current mode: `"brush"` or `"js"` (`"sh"` after `$` without the addon) |

### The brush object

With the addon, the `brush` global lets you read and write bash variables without leaving JavaScript:

```
brush$ x=hello
brush$ $
> brush.get("x")
"hello"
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

To develop brushjs, clone and build the brush addon:

```bash
git clone https://github.com/shima3/brushjs.git
cd brushjs
npm install
npm run build-brush
node bin/brushjs.js
```

The addon (`brush/`) is written in Rust using [brush](https://github.com/reubeno/brush), a bash-compatible shell. Building requires [cargo](https://rustup.rs/).

## How it works

brushjs embeds the brush shell (Rust/binary addon) in a Node.js process. Each line typed in brush mode is sent to the same shell instance, preserving state between calls. JavaScript runs in the main thread via Node.js's REPL, sharing the same process.

This is different from ShlJS's approach (`bashroom`), which spawns a new bash process per command.

## Comparison with ShlJS

| Feature | ShlJS | brushjs |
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
