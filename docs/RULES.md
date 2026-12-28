# Rules

Made from `src/rules.js` with `npm run docs`. Confidence can go down, never up, when cantfail sees signs of intent or of later handling.

## or-true

**|| true after a check** (high confidence)

In `check || other`, the shell runs `other` when the check fails, and the exit code is that of `other`. When `other` is `true`, `:`, `exit 0`, `echo` or anything else that always succeeds, the check cannot fail the step. If the right side could fail, or saves the result for later, cantfail stays silent.

## continue-on-error

**continue-on-error on a check step** (high confidence)

A step with `continue-on-error: true` never fails its job. The job shows a green tick and the failure is only visible to someone who opens the log. If a later step reads `steps.<id>.outcome`, the failure is handled and cantfail stays silent. Note that `steps.<id>.conclusion` does not work for this: after `continue-on-error` it is always `success`.

## job-continue-on-error

**continue-on-error on a whole job** (medium confidence)

With `continue-on-error: true` on a job, the workflow run is green even when that job fails. Jobs that need it also carry on. The job itself still gets a red mark in its own line, so it is reported with medium confidence and does not count as "can never fail". Values that come from the matrix (`${{ matrix.experimental }}`) are fine and not reported.

## pipe-swallow

**The pipe hides the exit code** (high confidence)

The exit code of `a | b` is the exit code of `b`. Only `set -o pipefail` changes that. GitHub runs a step with `bash -e {0}` when no shell is given, and that does not include pipefail. With `shell: bash` GitHub uses `bash --noprofile --norc -eo pipefail {0}`, which does. npm scripts and make recipes have no pipefail either.

## no-errexit

**A later command overwrites the result** (high confidence)

A script without `set -e` keeps going after a failure and returns the exit code of its last command. GitHub adds `-e` for you, but not when you give your own shell such as `bash -l {0}`, not after `set +e`, not inside a function that is called as `f || other`, not inside a script file, and not in npm scripts that join commands with `;`.

## forced-exit-0

**The script always ends with exit 0** (high confidence)

The failure is dropped because the script carries on and then says `exit 0`.

## and-list-ignored

**set -e does not cover a && b** (high confidence)

`set -e` ignores failures on the left side of `&&`. So in `npm test && echo ok`, followed by another line, a failing test does not stop the script. It only counts when the `&&` line is the last one. The same goes for `cd web && npm test && cd ..`.

## condition-ignored

**The check is only a condition** (high confidence)

`if npm test; then ...; fi` uses the result to choose a branch. When no branch exits with an error, a failing check ends in a green step.

## retry-loop

**The retry loop gives up quietly** (high confidence)

A loop such as `for i in 1 2 3; do npm test && break || sleep 5; done` ends with the exit code of `sleep` when every attempt fails. That is 0, so the step passes after three failures.

## negated

**! switches off set -e** (high confidence)

`set -e` ignores commands that start with `!`. So `! grep -r debugger src` does nothing when another line follows: whether grep finds something or not, the script carries on.

## background

**The check runs in the background** (medium confidence)

A command that ends with `&` always counts as a success. A plain `wait` also returns 0. Only `wait <pid>` returns the result of the job.

## find-exec

**find -exec ... \; drops the exit code** (high confidence)

`find -exec cmd {} \;` returns 0 even if `cmd` fails for every file. `find -exec cmd {} +` and `xargs` do return an error.

## make-ignore

**make ignores errors here** (high confidence)

A recipe line that starts with `-`, a `.IGNORE` target or `make -i` tells make to ignore the exit code.

## noop-script

**The script does nothing** (high confidence)

The script has the name of a check, and CI runs it, but it only prints a line or exits with 0.

## exit-zero

**The tool was told to exit with 0** (high confidence)

Options like `--exit-zero` (ruff, flake8, pylint, bandit) or `--issues-exit-code=0` (golangci-lint), `DISABLE_ERRORS: true` (super-linter) and `warn-only: true` (dependency-review-action) make the tool report problems and still succeed.

## report-only

**The tool only prints its findings** (high confidence)

Some tools exit with 0 when they find problems unless you ask otherwise: `gofmt -l` lists files and succeeds, `cppcheck` needs `--error-exitcode=1`, `semgrep scan` needs `--error`, `black --diff` and `isort --diff` need `--check`.

## no-tests

**There are no tests, and that passes** (high confidence)

`--passWithNoTests` is fine as long as there are tests. Here no test file was found, so the command succeeds without testing anything.

## empty-glob

**The test pattern matches no file** (high confidence)

Since version 21, `node --test` expands patterns itself, and a pattern without matches runs 0 tests and exits with 0.

## if-present-missing

**--if-present, but it is not present** (high confidence)

`npm run lint --if-present` succeeds when there is no such script. Here there is none, so nothing runs.

## no-assertions

**The test file checks nothing** (medium confidence)

The test script is a plain file without any assertion, throw or exit code. It can only fail by crashing.

## never-runs

**Switched off with a constant condition** (high confidence)

An `if:` that is always false skips the step or job. A skipped job counts as passed, also for required checks.

## always-true-if

**The condition is always true** (high confidence)

In `if:`, text outside `${{ }}` turns the whole condition into a string, and a non-empty string is true. `if: ${{ github.ref_name }} == 'main'` is therefore always true. actionlint reports this too. A condition written as `if: |` with `${{ }}` on the next line has the same problem according to actionlint and the source of the runner, because of the line break at the end. GitHub's own editor check skips that form on purpose, and big projects rely on it, so it is only listed with low confidence.

## gate-ignores-needs

**The summary job does not look at the results** (high confidence)

A job with `needs` and `if: always()` runs whatever happened before it. If it never reads `needs.*.result`, it is green even when every job before it failed. If that job is the required check, nothing is required.

## gate-skipped

**The summary job is skipped, not red** (high confidence)

When a job in `needs` fails, a job without `if: always()` is skipped. GitHub counts a skipped job as passed for required checks. So a summary job like this is green or grey, never red, and a pull request can be merged with failing tests if only the summary job is required.

## never-triggered

**The workflow never starts** (medium confidence)

Every trigger of the workflow has a filter that nothing in this repository can match: `paths` without a matching file, or `branches` that do not exist here (often `master` after a rename to `main`).

## pwsh-last-only

**PowerShell only reports the last program** (high confidence)

On Windows, steps run in PowerShell unless you set a shell. PowerShell does not stop when a program such as npm fails, and GitHub only looks at `$LASTEXITCODE` at the end. Every program but the last one can fail unnoticed.

## allow-failure

**allow_failure on a GitLab job** (medium confidence)

With `allow_failure: true` the pipeline passes when the job fails. GitLab shows an orange mark, so it does not count as "can never fail". `allow_failure: exit_codes` is not reported.

## after-script

**A check in after_script** (high confidence)

GitLab ignores the exit code of `after_script`.
