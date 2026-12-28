// Every rule: one case that must be found, and look-alikes that must stay quiet.
import assert from 'node:assert/strict';
import test from 'node:test';
import { RULE_IDS, scan } from '../src/index.js';
import { repo, rules, wf } from './helpers.js';

const step = (run, more = '') => `      - run: |\n${run.split('\n').map((l) => `          ${l}`).join('\n')}\n${more}`;

const cases = [
  ['|| true', step('npm test || true'), ['or-true:high'], { 'package.json': { scripts: { test: 'jest' } } }],
  ['best effort commands stay silent', step('docker rm -f db || true\nkill $PID || true\nn=$(grep -c x y || true)\ncodecov || true\ncurl -s x | tee y\ngit diff --quiet || true\nnpm audit fix || true\nxcodebuild -version || true'), []],
  ['continue-on-error', '      - run: pytest\n        continue-on-error: true\n', ['continue-on-error:high']],
  ['continue-on-error: false or dynamic', '      - run: pytest\n        continue-on-error: false\n      - run: mypy .\n        continue-on-error: ${{ matrix.experimental }}\n', []],
  ['outcome is read later', '      - id: t\n        run: pytest\n        continue-on-error: true\n      - if: steps.t.outcome == \'failure\'\n        run: exit 1\n', []],
  ['conclusion is the wrong field', '      - id: t\n        run: pytest\n        continue-on-error: true\n      - if: steps.t.conclusion == \'failure\'\n        run: exit 1\n', ['continue-on-error:high']],
  ['tee without pipefail', step('pytest | tee log.txt'), ['pipe-swallow:high']],
  ['tee with shell: bash', step('pytest | tee log.txt', '        shell: bash\n'), []],
  ['own shell without -e', step('pytest\necho done', '        shell: bash -l {0}\n'), ['no-errexit:high']],
  ['own shell with -e', step('pytest\necho done', '        shell: bash -el {0}\n'), []],
  ['a && b, then more', step('pytest && echo ok\necho bye'), ['and-list-ignored:high']],
  ['exit 0 at the end', step('set +e\npytest\nexit 0'), ['forced-exit-0:high']],
  ['if without else', step('if pytest; then echo ok; fi'), ['condition-ignored:high']],
  ['a check that should fail', step('if pytest bad.py; then echo oops; exit 1; else echo fine; fi'), []],
  ['an ERR trap does what set -e does', step('./ci.sh'), [], { 'ci.sh': '#!/bin/bash\nstop() { exit 1; }\ntrap stop ERR\npytest\necho done\n' }],
  ['a cleanup trap changes nothing', step('./ci.sh'), ['no-errexit:high'], { 'ci.sh': '#!/bin/bash\ntrap "rm -rf tmp" EXIT\npytest\necho done\n' }],
  ['saved output is passed on', step('eslint . > a.txt || true\nsed s/x/y/ a.txt > b.txt') + step('./compare.py b.txt'), ['or-true:low']],
  ['retry loop', step('for i in 1 2 3; do pytest && break || sleep 1; done'), ['retry-loop:high']],
  ['! grep, then more', step('! grep -r debugger src\necho ok'), ['negated:high']],
  ['! grep alone', step('! grep -r debugger src'), []],
  ['background', step('pytest &\nwait'), ['background:medium']],
  ['find -exec', step('find . -name "*.sh" -exec shellcheck {} \\;'), ['find-exec:high']],
  ['find -exec +', step('find . -name "*.sh" -exec shellcheck {} +'), []],
  ['--exit-zero', step('ruff check --exit-zero .'), ['exit-zero:high']],
  ['gofmt -l', step('gofmt -l .'), ['report-only:high']],
  ['gofmt -l used', step('test -z "$(gofmt -l .)"'), []],
  ['noop script', step('npm test'), ['noop-script:high'], { 'package.json': { scripts: { test: 'echo "no test specified" && exit 0' } } }],
  ['npm init default fails', step('npm test'), [], { 'package.json': { scripts: { test: 'echo "Error: no test specified" && exit 1' } } }],
  ['passWithNoTests without tests', step('npx vitest run --passWithNoTests'), ['no-tests:high']],
  ['passWithNoTests with tests', step('npx vitest run --passWithNoTests'), [], { 'src/a.test.ts': '' }],
  ['node --test without match', step("node --test 'test/**/*.spec.js'"), ['empty-glob:high'], { 'test/a.test.js': '' }],
  ['node --test with match', step("node --test 'test/**/*.test.js'"), [], { 'test/deep/a.test.js': '' }],
  ['node --test on compiled files', step("node --test 'dist/**/*.test.js'"), [], { 'test/a.test.ts': '' }],
  ['--if-present missing', step('npm run lint --if-present'), ['if-present-missing:high'], { 'package.json': { scripts: { build: 'tsc' } } }],
  ['--if-present there', step('npm run lint --if-present'), [], { 'package.json': { scripts: { lint: 'eslint .' } } }],
  ['test file without assertions', step('npm test'), ['no-assertions:medium'], { 'package.json': { scripts: { test: 'node test.js' } }, 'test.js': "import x from '../lib.js';\nconsole.log(x(1));\n" }],
  ['test file with assertions', step('npm test'), [], { 'package.json': { scripts: { test: 'node test.js' } }, 'test.js': "import assert from 'node:assert';\nassert(1);\n" }],
  ['if: false', '      - run: pytest\n        if: false\n', ['never-runs:high']],
  ['if: false with a reason', '      - run: pytest\n        # disabled until #12 is fixed\n        if: false\n', ['never-runs:low']],
  ['text around ${{ }}', "      - run: pytest\n        if: ${{ github.ref_name }} == 'main'\n", ['always-true-if:high']],
  ['if: | with ${{ }}', "      - run: pytest\n        if: |\n          ${{ github.ref_name == 'main' }}\n", ['always-true-if:low']],
  ['normal conditions', "      - run: pytest\n        if: ${{ github.ref_name == 'main' }}\n      - run: mypy .\n        if: |\n          github.ref_name == 'main'\n", []],
  ['script file without set -e', step('./ci.sh'), ['no-errexit:high'], { 'ci.sh': '#!/bin/sh\npytest\necho done\n' }],
  ['script file with set -e', step('./ci.sh'), [], { 'ci.sh': '#!/bin/sh\nset -e\npytest\necho done\n' }],
  ['bash file ignores the shebang flags', step('bash ci.sh'), ['no-errexit:high'], { 'ci.sh': '#!/bin/bash -e\npytest\necho done\n' }],
  ['npm script with ;', step('npm test'), ['no-errexit:high'], { 'package.json': { scripts: { test: 'jest; echo done' } } }],
  ['make -', step('make test'), ['make-ignore:high'], { Makefile: 'test: unit\nunit:\n\t-pytest\n' }],
  ['make pipe', step('make test'), ['pipe-swallow:high'], { Makefile: 'test:\n\tpytest | tee log\n' }],
  ['make is fine', step('make test'), [], { Makefile: 'PY ?= python3\ntest:\n\t@$(PY) -m pytest\n' }],
  ['marked as non-blocking', '      - name: Lint (non-blocking)\n        run: eslint . || true\n', ['or-true:low']],
  ['repair command', step('eslint --fix . || true'), ['or-true:low']],
  ['report read later', step('eslint . -f json > lint.json || true\npython report.py lint.json'), []],
  ['report read in a later step', step('eslint . -f json > lint.json || true') + step('python report.py lint.json'), ['or-true:low']],
  ['status looked at but never used to fail', step('set +e\npytest\nif [ $? -ne 0 ]; then echo failed; fi'), ['no-errexit:medium']],
  ['failure only steps', '      - if: failure()\n        run: npm test || true\n', []],
  ['PowerShell', '      - run: |\n          pytest\n          mypy .\n        shell: pwsh\n', ['pwsh-last-only:high']],
  ['PowerShell that looks at the exit code', '      - run: |\n          pytest\n          if ($LASTEXITCODE) { exit 1 }\n          mypy .\n        shell: pwsh\n', []],
];

for (const [name, steps, want, extra] of cases) {
  test(name, (t) => assert.deepEqual(rules(t, steps, extra), want));
}

test('Windows runners default to PowerShell', (t) => {
  const text = wf(step('pytest\nmypy .')).replace('ubuntu-latest', 'windows-latest');
  assert.deepEqual(scan(repo(t, { '.github/workflows/w.yaml': text })).findings.map((f) => f.rule), ['pwsh-last-only']);
  const matrix = wf(step('pytest\nmypy .'), '    strategy: {matrix: {os: [windows-latest, ubuntu-latest]}}\n').replace('ubuntu-latest\n', '${{ matrix.os }}\n');
  assert.deepEqual(scan(repo(t, { '.github/workflows/w.yaml': matrix })).findings, []);
});

test('job level continue-on-error', (t) => {
  assert.deepEqual(rules(t, step('pytest'), {}, '    continue-on-error: true\n'), ['job-continue-on-error:medium']);
  assert.deepEqual(rules(t, step('pytest'), {}, '    continue-on-error: ${{ matrix.x }}\n'), []);
});

const gate = (job) => `on: push\njobs:\n  test:\n    runs-on: x\n    steps: [{run: pytest}]\n  all-green:\n    needs: [test]\n    runs-on: x\n${job}`;
const gateRules = (t, job) => scan(repo(t, { '.github/workflows/ci.yml': gate(job) })).findings.map((f) => `${f.rule}:${f.confidence}`);

test('summary jobs', (t) => {
  assert.deepEqual(gateRules(t, '    if: always()\n    steps: [{run: echo ok}]\n'), ['gate-ignores-needs:high']);
  assert.deepEqual(gateRules(t, '    steps: [{run: echo ok}]\n'), ['gate-skipped:high']);
  assert.deepEqual(gateRules(t, "    steps:\n      - run: exit 1\n        if: contains(needs.*.result, 'failure')\n"), ['gate-skipped:high']);
  assert.deepEqual(gateRules(t, "    if: always()\n    steps:\n      - run: exit 1\n        if: contains(needs.*.result, 'failure')\n"), []);
  assert.deepEqual(gateRules(t, '    if: always()\n    steps:\n      - uses: re-actors/alls-green@release/v1\n        with: {jobs: "${{ toJSON(needs) }}"}\n'), []);
  assert.deepEqual(gateRules(t, '    if: failure()\n    steps: [{run: echo it broke}]\n'), []);
  assert.deepEqual(gateRules(t, '    if: always()\n    steps: [{uses: actions/download-artifact@v4}, {run: npm run report}]\n'), []);
});

test('a second job that can fail lowers the confidence', (t) => {
  const text = 'on: push\njobs:\n  a:\n    runs-on: x\n    steps: [{run: pytest || true}]\n  b:\n    runs-on: x\n    steps: [{run: pytest}]\n';
  const r = scan(repo(t, { '.github/workflows/ci.yml': text }));
  assert.equal(r.findings[0].confidence, 'medium');
  assert.equal(`${r.never}/${r.total}`, '1/2');
});

test('GitLab', (t) => {
  const r = scan(repo(t, { '.gitlab-ci.yml': [
    '.base: &b {image: node}', 'a:', '  <<: *b', '  script: [pytest]', '  allow_failure: true',
    'b:', '  script:', '    - pytest | tee log', '    - mypy . || true', '  after_script: [eslint .]',
    'c:', '  extends: a', '  script: !reference [a, script]', 'd:', '  script: [pytest]', '  allow_failure: {exit_codes: 3}', ''].join('\n') }));
  assert.deepEqual(r.findings.map((f) => `${f.places[0].job} ${f.rule}`).sort(), ['a allow-failure', 'b after-script', 'b or-true']);
});

test('hooks', (t) => {
  const r = scan(repo(t, {
    '.husky/pre-commit': 'npx lint-staged || true\n', '.husky/post-merge': 'eslint . || true\n',
    'lefthook.yml': 'pre-push:\n  commands:\n    t: {run: "jest; echo done"}\n',
    '.pre-commit-config.yaml': 'repos:\n  - repo: local\n    hooks:\n      - {id: m, entry: bash -c "mypy . || true"}\n',
  }));
  assert.deepEqual(r.findings.map((f) => `${f.file} ${f.rule}`).sort(), ['.husky/pre-commit or-true', '.pre-commit-config.yaml or-true', 'lefthook.yml no-errexit']);
});

test('composite actions and workspaces are followed', (t) => {
  const r = scan(repo(t, {
    '.github/workflows/ci.yml': wf('      - uses: ./.github/actions/check\n'),
    '.github/actions/check/action.yml': 'runs:\n  using: composite\n  steps:\n    - shell: bash\n      run: npm test --workspaces\n',
    'package.json': { workspaces: ['packages/*'] },
    'packages/a/package.json': { name: 'a', scripts: { test: 'jest || true' } },
    'packages/b/package.json': { name: 'b', scripts: { test: 'jest' } },
  }));
  assert.equal(r.total, 2);
  assert.equal(r.findings[0].file, 'packages/a/package.json');
  assert.equal(r.findings[0].line, 4);
});

test('every rule has texts', async () => {
  const { RULES } = await import('../src/rules.js');
  for (const id of RULE_IDS) {
    const r = RULES[id];
    assert.ok(r.title && r.doc.length > 40 && ['high', 'medium', 'low'].includes(r.confidence), id);
    assert.ok(r.why({ text: 'some long text' }).length > 10 && r.fix({}).length > 5, id);
  }
});
