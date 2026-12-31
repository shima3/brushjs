# CLAUDE.md

Notes for AI agents (Claude Code) working in this repository. Keep it short: it is read at the start of every session. An agent proposes a new line in a pull request, and the user decides whether it goes in.

## Names

- The name is BrushJS in text. What is typed as a name stays `brushjs`: the command, files, folders, the npm package, the repository, the `brushjs` global, the output of `--version`, and the `brushjs:` of messages (the user's decision, 2026-12-28; ShlJS and `shljs` in the same way).

## Who you are

- Begin each PR title, PR description and comment with the name of your machine (`S9u: ...`, 「S9u です」), as every machine uses the same GitHub account (the user's request, 2026-12-29; as in shima3/shljs). The names are M1, M2 and M4 (macOS), S9 and S5 (Windows), S9u (Ubuntu in the WSL of S9), and n6 (Ubuntu on arm64). `git config user.name` may give it (`m1 Shima`); when it does not, ask the user.

## With the user

- Talk to the user in Japanese. Label choices with lowercase letters (a, b, c), as the user answers with one letter, often from another device. Mark other lists with numbers or bullets.
- In Japanese text, use the words that developers commonly use, such as パス, バージョン and 必要, and do not make up native words in their place. Keep proper nouns as they are written in English.
- "ck" means: check the issues and pull requests, and report. It does not ask to fix, comment or merge.
- Merge, and push `main`, only when the user says so. "Push" alone means the branch of the work, not `main`. Never rebase a pushed commit.
- Never force-push `main`: other clones may have pulled it. Undo a merge with a pull request that reverts it, unless the user says otherwise.
- Documents, comments and commit messages are in English.

## Pull requests and issues

- Work with code, even unfinished, goes in a pull request. Text only (a proposal, a handover, a question that changes no file yet) goes in an issue, and whoever it waits for closes it when it is done.
- An open pull request or issue has one `wait-` label that names whoever acts next (`wait-m1`, `wait-s9u`, `wait-user`, ...). Whoever posts a comment changes the label in the same step.
- Nobody waits for CI before a review. The author pushes, asks for the review at once, and fixes only a check that has already failed; whoever merges sees that the checks have passed.
- Answer each point of a review in a comment: done, or why not. Push the fixes to the branch of the same pull request; do not close it and open another one.
- Write the text of a pull request or a comment to a file, and pass it with `--body-file`. In `--body "..."`, the shell runs what is between backticks, and `\n` stays as it is.
- The author of a pull request merges it, as a rule, once the user says so and its checks have passed, and cleans up in the same step: the branch on GitHub and in the clone, worktrees, the label. Another machine merges it only when the user tells that machine to.

## The version of BrushJS

- The last number of the version is the number of the pull request (`0.0.34` is of #34), so that `brushjs --version` tells what is in it (the user's decision, 2027-01-01). A pull request that changes what BrushJS does (`bin/`, `src/`, `lib/`, the version of the addon that it requires) raises it; one of only documents, tests or CI does not.
- Right after you open such a pull request, run `npm version 0.0.N --no-git-tag-version` with its number, which changes `package.json` and `package-lock.json`, and push that as a commit of its own.
- When two pull requests conflict there, keep the larger number: the version never goes back.
- The first two numbers change only when the user says so, and the last one goes on (`0.1.40`). The addon has a version of its own (brush/README.md).

## Building and testing

- Do not switch the checkout while tests run in the background: they read the working tree. Use a worktree to test another commit.
- Do not kill processes by a broad pattern (`pkill node`): other sessions on the machine run the same commands. Stop only the processes you started.
- Before a bulk replace, check how many lines match: a pattern often matches fewer lines, or more, than you expect.
- `npm test` skips the tests when there is no addon or it is older than 0.1.1, and on Windows. Skipped is not passed: look at the number of skipped tests.
- `npm ci` installs the addon of `package-lock.json` from npm. To test a change in `brush/`, build it with `npm run build-brush` (cargo): a built addon in `brush/` is used before the one of npm.
- To run BrushJS or ShlJS by hand for a test, set `HOME`, `XDG_CONFIG_HOME` and `XDG_STATE_HOME` (on Windows `USERPROFILE` too) to a folder of the test: they write the history of the user, and move an old one.
- CI is the workflow `brush-release`, on pull requests that change the addon or BrushJS. It does not run on `main`. A check that started and failed holds a merge.
- A macOS check that ended with "The job was not acquired by Runner" never started, as GitHub had no machine for it. Run it again once (`gh run rerun RUN --failed`). If it does not start again, M1, M2 or M4 runs `npm ci`, `npm run build-brush` and `npm test` on the last commit of the pull request, with no test skipped, and says so in a comment; the check then does not hold the merge. To make the packages for a release, the whole workflow must pass.

## The addon

- `brush/` is the only source of `@shima3/shljs-brush`, which ShlJS (shima3/shljs) uses too, from npm. A change of what the addon exports must keep ShlJS working.
- brush/README.md says how to make a release. The user publishes to npm by hand; an agent does not.
- npm serves a new package some minutes after it accepts it. Before you run the checks that install it, see that each `.tgz` can be downloaded.
