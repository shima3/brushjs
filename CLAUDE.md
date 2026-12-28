# CLAUDE.md

Notes for AI agents (Claude Code) working in this repository. Keep it short: it is read at the start of every session. An agent proposes a new line in a pull request, and the user decides whether it goes in.

## Names

- The name is BrushJS in text. What is typed as a name stays `brushjs`: the command, files, folders, the npm package, the repository, the `brushjs` global, the output of `--version`, and the `brushjs:` of messages (the user's decision, 2026-12-28; ShlJS and `shljs` in the same way).

## Who you are

- Begin each PR title, PR description and comment with the name of your machine (`S9u: ...`, 「S9u です」), as every machine uses the same GitHub account (the user's request, 2026-12-29; as in shima3/shljs). The names are M1, M2 and M4 (macOS), S9 and S5 (Windows), and S9u (Ubuntu in the WSL of S9). `git config user.name` may give it (`m1 Shima`); when it does not, ask the user.

## With the user

- Talk to the user in Japanese. Label choices with lowercase letters (a, b, c), as the user answers with one letter, often from another device. Mark other lists with numbers or bullets.
- "ck" means: check the issues and pull requests, and report. It does not ask to fix, comment or merge.
- Merge, and push `main`, only when the user says so. Never rebase a pushed commit. After a merge, delete the branch on GitHub and in the clone.
- Documents, comments and commit messages are in English.

## Building and testing

- `npm test` skips the tests when there is no addon or it is older than 0.1.1, and on Windows. Skipped is not passed: look at the number of skipped tests.
- `package-lock.json` still has the addon 0.1.0, so `npm ci` alone gives skipped tests. After it, run `npm install --no-save @shima3/shljs-brush@^0.1.1`, or build the addon with `npm run build-brush` (cargo). A built addon in `brush/` is used before the one of npm.
- To run BrushJS or ShlJS by hand for a test, set `HOME`, `XDG_CONFIG_HOME` and `XDG_STATE_HOME` (on Windows `USERPROFILE` too) to a folder of the test: they write the history of the user, and move an old one.
- CI is the workflow `brush-release`, on pull requests that change the addon or BrushJS. It does not run on `main`. A macOS job that ended with "The job was not acquired by Runner" never started: run it again.

## The addon

- `brush/` is the only source of `@shima3/shljs-brush`, which ShlJS (shima3/shljs) uses too, from npm. A change of what the addon exports must keep ShlJS working.
- brush/README.md says how to make a release. The user publishes to npm by hand; an agent does not.
- npm serves a new package some minutes after it accepts it. Before you run the checks that install it, see that each `.tgz` can be downloaded.
