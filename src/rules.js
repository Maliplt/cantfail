// Every rule: what it means, why it is true, how to fix it.
// `confidence` is the starting point; analysis lowers it when there are signs
// that the maintainer did it on purpose or handles the result elsewhere.

/**
 * @typedef {object} Rule
 * @property {string} title
 * @property {'high'|'medium'|'low'} confidence
 * @property {string} doc
 * @property {(d: any) => string} why
 * @property {(d: any) => string} fix
 */

const shellFlags = (f) => {
  if (!f) return 'this shell';
  if (f.origin === 'npm') return 'npm runs scripts with a plain `sh -c`';
  if (f.origin === 'make') return 'make runs recipe lines with a plain `sh -c`';
  if (f.label) return `this step runs with \`${f.label}\``;
  return 'this script does not use `set -e`';
};

const pipefail = (f) => {
  if (f?.origin === 'npm') return 'npm runs scripts with a plain `sh`, which has no pipefail';
  if (f?.origin === 'make') return 'make uses a plain `sh`, which has no pipefail';
  if (f?.origin === 'github' && f.implicit) return 'without `shell: bash`, GitHub runs steps with `bash -e {0}`, which has no pipefail';
  if (f?.label) return `this step runs with \`${f.label}\`, which has no pipefail`;
  return 'pipefail is not set here';
};

/** @type {Record<string, Rule>} */
export const RULES = {
  'or-true': {
    title: '|| true after a check',
    confidence: 'high',
    doc: 'In `check || other`, the shell runs `other` when the check fails, and the exit code is that of `other`. When `other` is `true`, `:`, `exit 0`, `echo` or anything else that always succeeds, the check cannot fail the step. If the right side could fail, or saves the result for later, cantfail stays silent.',
    why: (d) => `When the check fails, \`${d.rhs}\` runs instead and its success becomes the result.`,
    fix: (d) => (/…/.test(d.rhs ?? '') ? 'Remove the part after `||`, or keep the message and end with an error: `|| { echo ...; exit 1; }`.' : /^(echo|printf)/.test(d.rhs ?? '') ? `Remove \`|| ${d.rhs}\`, or keep the message and fail: \`|| { ${d.rhs}; exit 1; }\`.` : `Remove \`|| ${d.rhs}\`.`),
  },
  'continue-on-error': {
    title: 'continue-on-error on a check step',
    confidence: 'high',
    doc: 'A step with `continue-on-error: true` never fails its job. The job shows a green tick and the failure is only visible to someone who opens the log. If a later step reads `steps.<id>.outcome`, the failure is handled and cantfail stays silent. Note that `steps.<id>.conclusion` does not work for this: after `continue-on-error` it is always `success`.',
    why: (d) => (d.conclusion ? `The step is marked as passed whatever happens, and \`steps.${d.id}.conclusion\` is always \`success\` after continue-on-error.` : 'The step is marked as passed whatever happens, so the job stays green.'),
    fix: (d) => (d.conclusion ? `Compare \`steps.${d.id}.outcome\` instead of \`conclusion\`.` : 'Remove `continue-on-error: true`, or give the step an id and fail later on `steps.<id>.outcome`.'),
  },
  'job-continue-on-error': {
    title: 'continue-on-error on a whole job',
    confidence: 'medium',
    doc: 'With `continue-on-error: true` on a job, the workflow run is green even when that job fails. Jobs that need it also carry on. The job itself still gets a red mark in its own line, so it is reported with medium confidence and does not count as "can never fail". Values that come from the matrix (`${{ matrix.experimental }}`) are fine and not reported.',
    why: () => 'The workflow run stays green when this job fails. Only the line of the job itself turns red.',
    fix: () => 'Remove `continue-on-error: true`, or set it only for the experimental part of the matrix.',
  },
  'pipe-swallow': {
    title: 'The pipe hides the exit code',
    confidence: 'high',
    doc: 'The exit code of `a | b` is the exit code of `b`. Only `set -o pipefail` changes that. GitHub runs a step with `bash -e {0}` when no shell is given, and that does not include pipefail. With `shell: bash` GitHub uses `bash --noprofile --norc -eo pipefail {0}`, which does. npm scripts and make recipes have no pipefail either.',
    why: (d) => `The result of a pipe is the result of its last command, here \`${d.sink}\`; ${pipefail(d.frame)}.`,
    fix: (d) => (d.frame?.origin === 'github' ? 'Add `shell: bash` to the step (it turns on pipefail), or start the script with `set -o pipefail`.' : d.frame?.origin === 'npm' || d.frame?.shell === 'sh' ? 'Drop the pipe, or let the tool write the file itself (most test runners have a reporter or output option).' : 'Add `set -o pipefail` at the top.'),
  },
  'no-errexit': {
    title: 'A later command overwrites the result',
    confidence: 'high',
    doc: 'A script without `set -e` keeps going after a failure and returns the exit code of its last command. GitHub adds `-e` for you, but not when you give your own shell such as `bash -l {0}`, not after `set +e`, not inside a function that is called as `f || other`, not inside a script file, and not in npm scripts that join commands with `;`.',
    why: (d) => {
      const how = d.ignored ? '`set -e` is off for everything inside a function or group that is used with `||`, `&&`, `!` or `if`' : d.setE ? '`set +e` is on' : d.frame?.bypassed ? 'the script is started with `bash file`, so the `-e` in its first line is ignored' : shellFlags(d.frame);
      return `${how[0].toUpperCase()}${how.slice(1)}, so it continues and ends with the result of \`${d.last}\`.`;
    },
    fix: (d) => (d.ignored ? 'Join the commands inside with `&&`, or add `|| return 1` after the check.' : d.frame?.origin === 'npm' ? 'Join the commands with `&&` instead of `;`.' : d.setE ? 'Remove `set +e`, or save the exit code and `exit` with it at the end.' : d.frame?.origin === 'github' ? 'Use a shell with `-e`, for example `bash -el {0}`.' : 'Add `set -e` at the top of the script.'),
  },
  'forced-exit-0': {
    title: 'The script always ends with exit 0',
    confidence: 'high',
    doc: 'The failure is dropped because the script carries on and then says `exit 0`.',
    why: () => 'The script carries on after a failure and then ends with `exit 0`.',
    fix: () => 'Remove `exit 0`, and use `set -e` or `&&` so that a failure stops the script.',
  },
  'and-list-ignored': {
    title: 'set -e does not cover a && b',
    confidence: 'high',
    doc: '`set -e` ignores failures on the left side of `&&`. So in `npm test && echo ok`, followed by another line, a failing test does not stop the script. It only counts when the `&&` line is the last one. The same goes for `cd web && npm test && cd ..`.',
    why: () => '`set -e` ignores a failure on the left of `&&`, and more commands follow, so the script carries on.',
    fix: () => 'Put the check on a line of its own, or wrap the line in parentheses: `( cd web && npm test )`.',
  },
  'condition-ignored': {
    title: 'The check is only a condition',
    confidence: 'high',
    doc: '`if npm test; then ...; fi` uses the result to choose a branch. When no branch exits with an error, a failing check ends in a green step.',
    why: () => 'The result only chooses a branch of the `if`, and no branch ends with an error.',
    fix: () => 'Add an `else` branch with `exit 1`, or run the check outside the `if`.',
  },
  'retry-loop': {
    title: 'The retry loop gives up quietly',
    confidence: 'high',
    doc: 'A loop such as `for i in 1 2 3; do npm test && break || sleep 5; done` ends with the exit code of `sleep` when every attempt fails. That is 0, so the step passes after three failures.',
    why: () => 'When every attempt fails, the loop ends with the result of its last command, which is success.',
    fix: () => 'After the last attempt, fail: for example `[ "$i" = 3 ] && exit 1`, or use a retry action.',
  },
  negated: {
    title: '! switches off set -e',
    confidence: 'high',
    doc: '`set -e` ignores commands that start with `!`. So `! grep -r debugger src` does nothing when another line follows: whether grep finds something or not, the script carries on.',
    why: () => '`set -e` ignores commands that start with `!`, and more commands follow, so neither result stops the script.',
    fix: () => 'Write it as `if grep ...; then exit 1; fi`, or add `|| exit 1` after it.',
  },
  background: {
    title: 'The check runs in the background',
    confidence: 'medium',
    doc: 'A command that ends with `&` always counts as a success. A plain `wait` also returns 0. Only `wait <pid>` returns the result of the job.',
    why: () => 'A command started with `&` counts as a success, and nothing asks for its result later.',
    fix: () => 'Save the pid (`pid=$!`) and end with `wait "$pid"`.',
  },
  'find-exec': {
    title: 'find -exec ... \\; drops the exit code',
    confidence: 'high',
    doc: '`find -exec cmd {} \\;` returns 0 even if `cmd` fails for every file. `find -exec cmd {} +` and `xargs` do return an error.',
    why: (d) => `\`find\` returns 0 even when \`${d.inner}\` fails for every file.`,
    fix: () => 'End with `{} +` instead of `{} \\;`, or pipe the list to `xargs`.',
  },
  'make-ignore': {
    title: 'make ignores errors here',
    confidence: 'high',
    doc: 'A recipe line that starts with `-`, a `.IGNORE` target or `make -i` tells make to ignore the exit code.',
    why: (d) => (d.flag ? '`make -i` or `.IGNORE` tells make to ignore every error.' : 'The `-` at the start of the recipe line tells make to ignore the error.'),
    fix: (d) => (d.flag ? 'Remove `-i` / `.IGNORE`.' : 'Remove the `-`.'),
  },
  'noop-script': {
    title: 'The script does nothing',
    confidence: 'high',
    doc: 'The script has the name of a check, and CI runs it, but it only prints a line or exits with 0.',
    why: (d) => (d.many ? `CI runs \`${d.script}\` in ${d.many} packages, but every one of them only prints something and exits with 0.` : `CI runs \`${d.script}\`, but it only prints something and exits with 0.`),
    fix: () => 'Put a real check behind the name, or remove the step so nobody relies on it.',
  },
  'exit-zero': {
    title: 'The tool was told to exit with 0',
    confidence: 'high',
    doc: 'Options like `--exit-zero` (ruff, flake8, pylint, bandit) or `--issues-exit-code=0` (golangci-lint), `DISABLE_ERRORS: true` (super-linter) and `warn-only: true` (dependency-review-action) make the tool report problems and still succeed.',
    why: (d) => `\`${d.flag}\` makes the tool succeed even when it finds problems.`,
    fix: (d) => `Remove \`${d.flag}\`, or limit it to the rules that should only warn.`,
  },
  'report-only': {
    title: 'The tool only prints its findings',
    confidence: 'high',
    doc: 'Some tools exit with 0 when they find problems unless you ask otherwise: `gofmt -l` lists files and succeeds, `cppcheck` needs `--error-exitcode=1`, `semgrep scan` needs `--error`, `black --diff` and `isort --diff` need `--check`.',
    why: (d) => `\`${d.tool}\` prints what it finds and exits with 0.`,
    fix: (d) => (d.flag ? `Add \`${d.flag}\`.` : 'Use `test -z "$(gofmt -l .)"`.'),
  },
  'no-tests': {
    title: 'There are no tests, and that passes',
    confidence: 'high',
    doc: '`--passWithNoTests` is fine as long as there are tests. Here no test file was found, so the command succeeds without testing anything.',
    why: (d) => `\`${d.flag}\` makes an empty run succeed, and no test file was found in ${d.where}.`,
    fix: (d) => `Add a test, and remove \`${d.flag}\`.`,
  },
  'empty-glob': {
    title: 'The test pattern matches no file',
    confidence: 'high',
    doc: 'Since version 21, `node --test` expands patterns itself, and a pattern without matches runs 0 tests and exits with 0.',
    why: (d) => `\`${d.glob}\` matches no file in this repository, and \`node --test\` succeeds with 0 tests.`,
    fix: () => 'Correct the pattern.',
  },
  'if-present-missing': {
    title: '--if-present, but it is not present',
    confidence: 'high',
    doc: '`npm run lint --if-present` succeeds when there is no such script. Here there is none, so nothing runs.',
    why: (d) => `There is no \`${d.script}\` script in ${d.where}, and \`--if-present\` turns that into a success.`,
    fix: (d) => `Add the \`${d.script}\` script, or remove the step.`,
  },
  'no-assertions': {
    title: 'The test file checks nothing',
    confidence: 'medium',
    doc: 'The test script is a plain file without any assertion, throw or exit code. It can only fail by crashing.',
    why: (d) => `\`${d.path}\` contains no assertion, throw or exit code, so it only fails if it crashes.`,
    fix: () => 'Use `node:assert`, or move the file to `node --test`.',
  },
  'never-runs': {
    title: 'Switched off with a constant condition',
    confidence: 'high',
    doc: 'An `if:` that is always false skips the step or job. A skipped job counts as passed, also for required checks.',
    why: (d) => `\`if: ${d.expr}\` is always false, so this ${d.what} is skipped, and skipped counts as passed.`,
    fix: () => 'Remove the condition, or delete the part that no longer runs.',
  },
  'always-true-if': {
    title: 'The condition is always true',
    confidence: 'high',
    doc: 'In `if:`, text outside `${{ }}` turns the whole condition into a string, and a non-empty string is true. `if: ${{ github.ref_name }} == \'main\'` is therefore always true. actionlint reports this too. A condition written as `if: |` with `${{ }}` on the next line has the same problem according to actionlint and the source of the runner, because of the line break at the end. GitHub\'s own editor check skips that form on purpose, and big projects rely on it, so it is only listed with low confidence.',
    why: (d) => (d.space ? 'White space around `${{ }}` (here from the block style) turns the condition into text, and text counts as true.' : 'Text outside `${{ }}` turns the condition into a string, and a non-empty string is always true.'),
    fix: (d) => `Write it without \`\${{ }}\`: \`if: ${d.better}\`.`,
  },
  'gate-ignores-needs': {
    title: 'The summary job does not look at the results',
    confidence: 'high',
    doc: 'A job with `needs` and `if: always()` runs whatever happened before it. If it never reads `needs.*.result`, it is green even when every job before it failed. If that job is the required check, nothing is required.',
    why: (d) => `It runs even when ${d.needs} failed, and never reads \`needs.*.result\`, so it is always green.`,
    fix: () => "Add a step: `if: contains(needs.*.result, 'failure') || contains(needs.*.result, 'cancelled')` with `run: exit 1`.",
  },
  'gate-skipped': {
    title: 'The summary job is skipped, not red',
    confidence: 'high',
    doc: 'When a job in `needs` fails, a job without `if: always()` is skipped. GitHub counts a skipped job as passed for required checks. So a summary job like this is green or grey, never red, and a pull request can be merged with failing tests if only the summary job is required.',
    why: (d) => (d.reads ? `When ${d.needs} fails this job is skipped before it can read the result, and GitHub treats a skipped required check as passed.` : `When ${d.needs} fails this job is skipped, not red, and GitHub treats a skipped required check as passed.`),
    fix: (d) => (d.reads ? 'Add `if: always()` to the job.' : "Add `if: always()` to the job and a step that fails: `if: contains(needs.*.result, 'failure')` with `run: exit 1`."),
  },
  'never-triggered': {
    title: 'The workflow never starts',
    confidence: 'medium',
    doc: 'Every trigger of the workflow has a filter that nothing in this repository can match: `paths` without a matching file, or `branches` that do not exist here (often `master` after a rename to `main`).',
    why: (d) => d.text,
    fix: (d) => (d.kind === 'paths' ? 'Correct the `paths` patterns.' : `Add \`${d.branch}\` to \`branches\`.`),
  },
  'pwsh-last-only': {
    title: 'PowerShell only reports the last program',
    confidence: 'high',
    doc: 'On Windows, steps run in PowerShell unless you set a shell. PowerShell does not stop when a program such as npm fails, and GitHub only looks at `$LASTEXITCODE` at the end. Every program but the last one can fail unnoticed.',
    why: (d) => `PowerShell does not stop when a program fails, and the step ends with the result of \`${d.last}\`.`,
    fix: () => 'Give each check its own step, or use `shell: bash`.',
  },
  'allow-failure': {
    title: 'allow_failure on a GitLab job',
    confidence: 'medium',
    doc: 'With `allow_failure: true` the pipeline passes when the job fails. GitLab shows an orange mark, so it does not count as "can never fail". `allow_failure: exit_codes` is not reported.',
    why: () => 'The pipeline passes when this job fails.',
    fix: () => 'Remove `allow_failure: true`, or limit it with `allow_failure: exit_codes`.',
  },
  'after-script': {
    title: 'A check in after_script',
    confidence: 'high',
    doc: 'GitLab ignores the exit code of `after_script`.',
    why: () => 'GitLab ignores the exit code of `after_script`.',
    fix: () => 'Move the check to `script`.',
  },
};

export const RULE_IDS = Object.keys(RULES);
