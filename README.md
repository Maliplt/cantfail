# cantfail

[![ci](https://github.com/Maliplt/cantfail/actions/workflows/ci.yml/badge.svg)](https://github.com/Maliplt/cantfail/actions/workflows/ci.yml)

Find the CI checks that can never go red.

```sh
npx cantfail
```

> Not on npm yet. Until then, run it from GitHub: `npx github:Maliplt/cantfail`. The `npx` name and the GitHub Action start to work when it is.

![cantfail finds 4 of 6 checks in a demo repo that can never fail](assets/demo.svg)

This is real output from the small demo repo in [`scripts/demo.js`](scripts/demo.js). No config, no account. It reads files and changes nothing.

## Why

A green tick only means something if the check could have been red. Some checks can't:

- `npm test | tee test.log` passes when the tests fail, because the default shell of a GitHub step has no `pipefail`.
- `npm run lint` is green forever when `package.json` says `"lint": "eslint . || true"`.
- An "all green" job with `if: always()` that never reads the results of the jobs before it is green even when all of them failed.

Nobody notices, because nothing ever complains. cantfail follows every step to the command it really runs, and asks one question: if this fails, does anything turn red?

## What it follows

GitHub workflow, step, local composite action, npm / pnpm / yarn / bun script (workspaces too), shell script, Makefile target, check. It also reads `.gitlab-ci.yml`, husky, lefthook, simple-git-hooks and local pre-commit hooks. In a repo without CI it looks at the scripts in `package.json`.

It does not search for `|| true`. It parses the shell script and works out what the exit code will be when the check fails, with the flags the shell really gets: `bash -e {0}` by default, `bash --noprofile --norc -eo pipefail {0}` with `shell: bash`, PowerShell on Windows runners, plain `sh -c` for npm and make.

## See for yourself: `--prove`

```text
$ npx cantfail --prove
high   .github/workflows/ci.yml:10  pipe-swallow
       npm test | tee test.log
       ...
       proof: ran the control flow with `bash -e`: the check failed, exit code 0
         | check_fails | ok
```

It takes the control flow of the script and replaces every command with a stub: the check in question returns 1, everything else returns 0. That skeleton runs in a real shell, in an empty temp folder, with an empty `PATH`. Conditions it can't know are tried both ways. No command from your repo is ever executed. If the skeleton does end red, the finding is dropped. Findings that are about the CI service and not about the shell say "not simulated", and so do scripts with more than 6 unknown conditions.

## What it finds

| Rule | Example |
|---|---|
| `or-true` | `pytest \|\| true`, `tsc \|\| echo "type errors"` |
| `pipe-swallow` | `npm test \| tee log` without pipefail |
| `continue-on-error`, `job-continue-on-error` | on a check, and nothing reads `outcome` later |
| `no-errexit`, `forced-exit-0` | `jest; echo done`, `set +e`, scripts without `set -e` |
| `and-list-ignored` | `npm test && echo ok`, then another line. `set -e` ignores it |
| `negated` | `! grep -r debugger src`, then another line. Also ignored |
| `condition-ignored`, `retry-loop`, `background` | `if npm test; then ...; fi` without an `else` |
| `gate-ignores-needs`, `gate-skipped` | summary jobs that are green or skipped when tests fail |
| `never-runs`, `never-triggered`, `always-true-if` | `if: false`, `paths:` that match nothing, `if: ${{ x }} == 'y'` |
| `noop-script`, `if-present-missing`, `no-tests`, `empty-glob`, `no-assertions` | checks with nothing behind them |
| `exit-zero`, `report-only`, `find-exec`, `make-ignore` | `ruff --exit-zero`, `gofmt -l`, `find -exec eslint {} \;`, `-pytest` in a Makefile |
| `pwsh-last-only` | two programs in one PowerShell step |
| `allow-failure`, `after-script` | GitLab |

`npx cantfail --explain pipe-swallow` tells you more. All rules are in [docs/RULES.md](docs/RULES.md).

## Low noise

Most `|| true` in real workflows is fine: `docker rm`, `kill`, cache and upload steps, `grep` inside `$( )`. cantfail only looks at test, lint, type, build and audit commands, and says nothing about the rest.

Each finding has a confidence. Only **high** makes the exit code 1. A finding goes down to low, and is hidden without `--all`, when:

- a name or comment says it is on purpose ("non-blocking", "allowed to fail", "until #12 is fixed")
- a later step uses the saved output
- the command repairs files (`eslint --fix || true`)
- another step runs the same tool and can fail

How good is that? See "How it was checked" below.

## Options

```text
npx cantfail [folder] [options]

--prove            run each finding's control flow with stubs
--all              also list low confidence findings
--fail-on <level>  exit with 1 on: high (default), medium, never
--json             full result as JSON
--sarif            SARIF 2.1.0 for code scanning
--github           annotations for a GitHub Actions log
--rules            list the rules
--explain <rule>   explain one rule
```

Exit codes: 0 nothing found at that level, 1 findings, 2 wrong usage or an internal error.

Silence a finding on its line or the line above, with a reason:

```yaml
- run: npm run lint || true  # cantfail-ignore: advisory until we fix #12
```

`# cantfail-ignore[or-true]: reason` silences one rule only. JSON has no comments, so for scripts use `package.json`: `"cantfail": { "ignore": { "lint": "advisory for now" } }`.

## In CI

```yaml
- uses: actions/checkout@v4
- uses: Maliplt/cantfail@v0.1.0
```

or `- run: npx cantfail --github`.

From code: `import { scan } from 'cantfail'`, then `scan('.').findings`. Types are included.

## How it was checked

- The interpreter for shell exit codes is compared with real `bash` and `dash` on random scripts (`test/fuzz.test.js`). 250 scripts run with every `npm test` (25 on Windows, none with the old bash 3.2 of macOS); more than 10,000 were run during development.
- It was run on 578 popular public repos (13,453 checks). It only read their files. Every high and medium finding was read by hand.
  - First look at 98 repos it had never seen: only 15 of 22 high findings were right. The seven false alarms led to fixes (ERR traps, checks that are meant to fail, results compared in a later step, and more).
  - Next 94 unseen repos, after those fixes: 10 findings (8 high, 2 medium), all 10 right. In one of them a later step checks the same thing anyway.
  - The final version on all 578 repos: 52 high findings, all right. 57 medium findings, 55 right; the other two are in a branch of a script that CI does not use. Most of these repos were used for tuning, so expect it to be a bit worse on yours.
  - "Right" means the check really cannot turn its job red (for `job-continue-on-error`: the run). It does not mean the maintainers did not want that. Some of them surely did.
  - 542 of the 578 repos had no check that can never fail. Finding nothing is the normal result.

## Limits

- It says "this cannot fail", not "this is a mistake". Sometimes it is a choice nobody wrote down. Write the reason in a comment and cantfail is quiet.
- It knows checks by their command names. Your own `./verify-things` is followed if it is a shell script. If it is a Python or Node program, cantfail does not look inside.
- It does not know which checks are required in your repo settings. `gate-skipped` matters when the summary job is the required one.
- Reusable workflows in other repos, GitLab `include:`, and what a third party action does with a failure are not followed.
- PowerShell is only judged when the step is a plain list of commands. `cmd` steps are skipped.
- `if: |` with `${{ }}` inside is only listed with `--all`. actionlint and the runner source say it is always true, but GitHub's own editor check skips it and some big projects rely on it. I have not tested it on a live runner.
- One runtime dependency: [`yaml`](https://github.com/eemeli/yaml) (ISC, no dependencies of its own). Workflows use anchors, block scalars and flow maps, and a parser that is wrong in rare cases would make this tool wrong in rare cases.
- The test suite was run on Linux and with a Windows build of Node under Wine. `--prove` needs `bash` or `sh` (on Windows it looks for Git for Windows) and was only tested on Linux. Real Windows and macOS were not tested.

## How is this different from ...

- [actionlint](https://github.com/rhysd/actionlint) checks that workflows are correct, runs shellcheck on them, and also finds always-true and constant `if:` conditions. Use it. It does not ask whether a failing check is lost on the way, and does not follow npm scripts or Makefiles.
- [fakegreen](https://github.com/fitzyracing1/fakegreen) looks at a diff and catches new tricks, such as skipped tests, weaker assertions or an added `|| true`. It is made for reviewing changes. cantfail looks at everything that is already there.
- [falsegreen](https://github.com/vinicq/falsegreen) finds Python tests that assert nothing. cantfail does not read your tests, apart from the small `no-assertions` rule.

## Licence

MIT
