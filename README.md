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
Welcome to brushjs.
$ switches between JavaScript and brush mode.
It is in JavaScript mode now.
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

- **Brush mode** (prompt `brush$ `): Lines are sent to the brush shell. `pwd`, `ls`, `cd`, `echo`, etc. work as expected. Shell state (variables, working directory, functions) persists between lines.

- **JavaScript mode** (prompt `> `): Lines are evaluated as JavaScript. All Node.js globals are available. Top-level declarations (`const`, `let`, `function`, `import`) persist between lines.

In both modes:
- Line history (↑/↓) is saved and restored between sessions
- An rc file (`~/.config/brushjs/rc.shljs`) is run on startup

### The brush object

In both modes, the `brush` global lets you read and write bash variables without leaving JavaScript:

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
| `brush.get(name)` | Get a variable value |
| `brush.set(name, value)` | Set a variable value |
| `brush.unset(name)` | Unset a variable |
| `brush.names(pattern)` | List variable names matching pattern |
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
