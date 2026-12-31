# Tests by hand

`npm test` does not run these. Most look for faults that come once in some hundred or thousand times, so they take a minute, and a run without a fault does not prove that there is none. Run them after a change of `brush/`, or of the version of brush.

| File | Where | What for |
|---|---|---|
| `signals.py` | Linux, macOS; Python 3.9 or later | Ctrl-C and Ctrl-Z again and again |
| `windows.ps1` | Windows | Ctrl-C again and again |
| `compare.mjs` | all | what the built-in commands write, in two versions |
| `wide-gap.patch` | Linux, macOS | makes the faults of Ctrl-C come more often |
| `fork-getpid.c` | macOS | the ID of a child just after fork |
| `parent-getpid.c` | Linux | gives a child the ID that macOS gives it |

## signals.py: Ctrl-C and Ctrl-Z again and again

```bash
npm run build-brush
```

```bash
python3 test/manual/signals.py
```

It runs eight BrushJS at the same time (`--jobs 9` for one of each form), each with one form of line, for 50 seconds, and counts what came of it. The exit status is 0 when all are `ok`. The programs have a home folder of their own, not the one of the user.

| Form | The line | After Ctrl-C |
|---|---|---|
| `plain` | `sleep 5; echo ...` | no output |
| `subst` | `x=$(sleep 5; echo ...)` | no output |
| `pipe` | `{ sleep 5; echo ...; } \| cat` | no output |
| `assign` | `sleep 5; late=...` | the variable is not set |
| `redirect` | `sleep 5; > file` | there is no file |
| `read` | `read v < <(sleep 5); late=...` | the variable is not set |
| `nested` | `read v < <(read w < <(sleep 5); echo ...); echo ... > file` | there is no file |
| `wait` | `sleep 5 & wait; echo ... > file` | there is no file |
| `stop` | `sleep 1; echo ...` | Ctrl-Z stops it, `fg` goes on |

| Result | What happened |
|---|---|
| `rest ran` | the rest of the line ran after Ctrl-C ([#25](https://github.com/shima3/brushjs/pull/25)) |
| `ended` | BrushJS or ShlJS ended with the line ([#26](https://github.com/shima3/brushjs/pull/26)) |
| `Ctrl-C lost`, `Ctrl-Z lost` | the line went on |
| `wrong status` | `$?` was not 130 |

For some forms only, longer, or in ShlJS with the addon built here:

```bash
python3 test/manual/signals.py --seconds 120 plain subst
```

```bash
python3 test/manual/signals.py --shljs ../shljs
```

`--brushjs DIR` takes another clone, to compare two versions. Do so at the same load, as the load changes the counts.

Known on 2026-12-30: `rest ran` still comes now and then, on macOS once in some thousand times (the limits in #25). A Ctrl-Z in the first moments of a command can be lost, so `stop` waits before it presses the key. With version 0.1.4 of the addon, `read` gives `Ctrl-C lost`. With 0.1.5, the rest of such a line can run, on macOS about once in some thousand times ([#35](https://github.com/shima3/brushjs/issues/35)), and `nested` often gives `Ctrl-C lost` ([#36](https://github.com/shima3/brushjs/pull/36)). With 0.1.5, the rest of `wait` can run too, but only the build of `wide-gap.patch` has shown it ([#37](https://github.com/shima3/brushjs/issues/37)).

## windows.ps1: Ctrl-C in a console of Windows

`npm test` skips the tests of the addon on Windows. In a clone with a built addon, or with that of npm (`npm ci`):

```powershell
powershell -ExecutionPolicy Bypass -File test\manual\windows.ps1
```

It starts six BrushJS, each in a hidden console of its own and with a home folder of its own, types lines for 45 seconds, and presses Ctrl-C at 0 to 120 ms after the line has begun to wait. The results have the names of `signals.py`, and `slowest` is the longest time from Ctrl-C to the next line. `-Seconds 120` runs it longer, `-BrushJS DIR` takes another clone, and `-Tools DIR` is the folder of `sleep` and `cat` (default: that of Git for Windows).

| Form | The line |
|---|---|
| `plain` | `sleep 5; echo >late` |
| `subst` | `x=$(sleep 5; echo >late)` |
| `pipe` | `{ sleep 5; echo >late; } \| cat` |
| `read` | `read v < <(sleep 5); echo >late` |
| `wait` | `sleep 5 & wait; echo >late` |
| `loop` | `true.exe; while :; do :; done; echo >late` |

With version 0.1.4 of the addon, `wait` gives `Ctrl-C lost`, `wrong status` and `rest ran`: Ctrl-C was lost while the `sleep` in the background started ([#30](https://github.com/shima3/brushjs/pull/30)).

## compare.mjs: the built-in commands of two versions

```bash
node test/manual/compare.mjs ../brushjs-old
```

It runs each line of `compare.txt` as a script in the BrushJS of that folder and in this one, and shows those whose output, errors or status differ. The exit status is 0 when none does. A difference is not a fault by itself: a change may have meant it. A second folder takes the place of this one. The old one needs an addon: for the last version on npm, `npm ci` in a clone. On Windows, add the `usr\bin` of Git for Windows to `PATH` first, as some lines use `sleep` and `cat`.

## wide-gap.patch: make the faults come more often

It makes the time between the look for Ctrl-C and the next step of brush 1 ms longer, and the handler of SIGINT 5 ms late. Use it in a copy of the repository, and never commit the result. The copy has the last commit, not the changes that are not committed yet:

```bash
git worktree add --detach ../brushjs-wide
```

```bash
cd ../brushjs-wide && npm ci && git apply test/manual/wide-gap.patch && npm run build-brush && python3 test/manual/signals.py
```

With it, `rest ran` is expected: on M1 about 1 in 20 for `assign` and `redirect`, and 1 in some hundred for `plain` and `subst`. On S9u (Linux) it was about 1 in 10 for `subst` and `pipe`, and 0 for the others. A change that mends the limits in #25 should bring these to 0. When the patch does not apply any more, put its four lines in by hand.

## fork-getpid.c: the ID of a child just after fork

It shows the cause of #26 without the addon: on macOS, `getpid()` in a signal handler sometimes gives the ID of the parent. The exit status is 1 when it did.

```bash
cc test/manual/fork-getpid.c -o /tmp/fork-getpid && /tmp/fork-getpid
```

## parent-getpid.c: the same on Linux

With it, `getpid()` gives the ID of the parent in every child until it runs a program. Without the change of #26, `ended` comes often in ShlJS:

```bash
cc -shared -fPIC test/manual/parent-getpid.c -o /tmp/parent-getpid.so
```

```bash
LD_PRELOAD=/tmp/parent-getpid.so python3 test/manual/signals.py --shljs ../shljs plain subst
```
