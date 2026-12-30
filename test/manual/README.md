# Tests by hand

`npm test` does not run these. They look for faults that come once in some hundred or thousand times, so they take a minute, and a run without a fault does not prove that there is none. Run them after a change of `brush/`, or of the version of brush. They need Linux or macOS, and Python 3.9 or later.

## signals.py: Ctrl-C and Ctrl-Z again and again

```bash
npm run build-brush
```

```bash
python3 test/manual/signals.py
```

It runs six BrushJS at the same time, each with one form of line, for 50 seconds, and counts what came of it. The exit status is 0 when all are `ok`. The programs have a home folder of their own, not the one of the user.

| Form | The line | After Ctrl-C |
|---|---|---|
| `plain` | `sleep 5; echo ...` | no output |
| `subst` | `x=$(sleep 5; echo ...)` | no output |
| `pipe` | `{ sleep 5; echo ...; } \| cat` | no output |
| `assign` | `sleep 5; late=...` | the variable is not set |
| `redirect` | `sleep 5; > file` | there is no file |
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

Known on 2026-12-30: `rest ran` still comes now and then, on macOS once in some thousand times (the limits in #25). A Ctrl-Z in the first moments of a command can be lost, so `stop` waits before it presses the key.

## wide-gap.patch: make the faults come more often

It makes the time between the look for Ctrl-C and the next step of brush 1 ms longer, and the handler of SIGINT 5 ms late. Use it in a copy of the repository, and never commit the result. The copy has the last commit, not the changes that are not committed yet:

```bash
git worktree add --detach ../brushjs-wide
```

```bash
cd ../brushjs-wide && npm ci && git apply test/manual/wide-gap.patch && npm run build-brush && python3 test/manual/signals.py
```

With it, `rest ran` is expected: on M1 about 1 in 20 for `assign` and `redirect`, and 1 in some hundred for `plain` and `subst`. On S9u (Linux) it was about 1 in 10 for `subst` and `pipe`, and 0 for the others. A change that mends the limits in #25 should bring these to 0. When the patch does not apply any more, put its three lines in by hand.

## fork-getpid.c: the ID of a child just after fork

It shows the cause of #26 without the addon: on macOS, `getpid()` in a signal handler sometimes gives the ID of the parent. The exit status is 1 when it did.

```bash
cc test/manual/fork-getpid.c -o /tmp/fork-getpid && /tmp/fork-getpid
```
