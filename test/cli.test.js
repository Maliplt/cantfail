import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { scan } from '../src/index.js';
import { findShells } from '../src/prove.js';
import { cli, repo, wf } from './helpers.js';

const BAD = { '.github/workflows/ci.yml': wf('      - run: npm test || true\n      - run: npx tsc\n'), 'package.json': { scripts: { test: 'jest' } } };

test('headline, details and exit codes', (t) => {
  const dir = repo(t, BAD);
  const r = cli([], { cwd: dir });
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stdout, /^\n1 of 2 checks in this repo can never fail\n/);
  assert.match(r.stdout, /\.github\/workflows\/ci\.yml:6 {2}or-true/);
  assert.match(r.stdout, /fix: Remove `\|\| true`/);
  assert.ok(!r.stdout.includes('\u001b['));
  assert.equal(cli([dir, '--fail-on', 'never']).status, 0);
  assert.equal(cli([dir, '--fail-on=never']).status, 0);
  assert.ok(cli([dir], { env: { FORCE_COLOR: '1' } }).stdout.includes('\u001b[31m'));
});

test('a good repo exits 0', (t) => {
  const r = cli([repo(t, { '.github/workflows/ci.yml': wf('      - run: npx jest\n      - run: npx tsc\n') })]);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /All 2 checks in this repo can fail\./);
});

test('medium findings fail only with --fail-on medium', (t) => {
  const dir = repo(t, { '.github/workflows/ci.yml': wf('      - run: pytest\n', '    continue-on-error: true\n') });
  assert.equal(cli([dir]).status, 0);
  assert.equal(cli([dir, '--fail-on', 'medium']).status, 1);
});

test('empty folder, empty and broken files', (t) => {
  assert.match(cli([repo(t, {})]).stdout, /Nothing to look at/);
  const r = cli([repo(t, { '.github/workflows/a.yml': '', '.github/workflows/b.yml': 'jobs: [1\n x: }', '.github/workflows/c.yml': 'jobs:\n  a: 5\n  b: {steps: 3}\n  c: {steps: [null, 1, {run: null}, {run: 5}]}\n', '.github/workflows/d.yml': Buffer.from([0xff, 0xfe, 0x61, 0, 0x3a, 0]), 'package.json': '{ nope' })]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /b\.yml:\d+: not valid YAML/);
});

test('without CI it looks at the local scripts', (t) => {
  const r = cli([repo(t, { 'package.json': { scripts: { test: 'echo none', lint: 'eslint . || true', dev: 'vite' } } })]);
  assert.match(r.stdout, /2 of 2 checks in this repo \(no CI found, looking at local scripts\) can never fail/);
});

test('usage errors are one line and exit 2', (t) => {
  for (const args of [['--nope'], ['--explain', 'nope'], ['--explain'], ['--fail-on', 'x'], ['a', 'b'], ['--json', '--sarif'], [path.join(repo(t, {}), 'missing')]]) {
    const r = cli(args);
    assert.equal(r.status, 2, args.join(' '));
    assert.match(r.stderr, /^cantfail: .+\n$/);
  }
  assert.equal(cli(['--help']).status, 0);
  assert.equal(cli(['--rules']).status, 0);
  assert.match(cli(['--explain', 'pipe-swallow']).stdout, /pipefail/);
  assert.match(cli(['--version']).stdout, /^\d+\.\d+\.\d+\n$/);
});

test('cantfail-ignore', (t) => {
  const dir = repo(t, {
    '.github/workflows/ci.yml': wf('      - run: npm test || true # cantfail-ignore: advisory\n      # cantfail-ignore[or-true]: later\n      - run: npx tsc || true\n      # cantfail-ignore[pipe-swallow]: wrong rule\n      - run: npx eslint . || true\n      - run: npm run lint\n'),
    'package.json': { cantfail: { ignore: { lint: 'known' } }, scripts: { test: 'jest', lint: 'oxlint; true' } },
  });
  const r = scan(dir);
  assert.deepEqual(r.suppressed.map((s) => s.reason).sort(), ['advisory', 'known', 'later']);
  assert.deepEqual(r.findings.map((f) => f.command), ['npx eslint .']);
  assert.equal(r.never, 1);
});

test('json, sarif and github output', (t) => {
  const dir = repo(t, BAD);
  const j = JSON.parse(cli([dir, '--json']).stdout);
  assert.equal(j.never, 1);
  assert.equal(j.findings[0].file, '.github/workflows/ci.yml');
  assert.ok(!JSON.stringify(j).includes('parent'));
  const s = JSON.parse(cli([dir, '--sarif']).stdout);
  assert.equal(s.version, '2.1.0');
  assert.equal(s.runs[0].results[0].locations[0].physicalLocation.region.startLine, 6);
  assert.equal(s.runs[0].tool.driver.rules[s.runs[0].results[0].ruleIndex].id, 'or-true');
  assert.match(cli([dir, '--github']).stdout, /^::error file=\.github\/workflows\/ci\.yml,line=6,title=cantfail%3A /);
});

test('--prove shows exit code 0 and never runs commands of the repo', { skip: !findShells().bash && 'no bash here' }, (t) => {
  const steps = ['touch pwned || true; npm test || true', 'node -e "require(\'fs\').writeFileSync(\'pwned\', \'\')" && pytest | tee pwned', './evil.sh | cat', '$(touch pwned) || eslint . || true > pwned', 'npx jest `touch pwned` || true'];
  const dir = repo(t, {
    '.github/workflows/ci.yml': wf(steps.map((s) => `      - run: |\n          ${s}\n`).join('')),
    'evil.sh': '#!/bin/sh\ntouch pwned\nmypy . ; echo > pwned\n',
    'package.json': { scripts: { test: 'touch pwned; jest' } },
  });
  const r = cli([dir, '--prove', '--json'], { cwd: dir });
  assert.equal(r.status, 1, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.ok(j.findings.length >= 4);
  for (const f of j.findings) {
    assert.equal(f.simulation.status, 'proved', JSON.stringify(f));
    assert.deepEqual(f.simulation.exitCodes, [0]);
    assert.doesNotMatch(f.simulation.skeleton, /touch|npm|evil|pwned|writeFile/);
  }
  assert.ok(!existsSync(path.join(dir, 'pwned')));
  assert.match(cli([dir, '--prove']).stdout, /proof: ran the control flow with `bash -e`: the check failed, exit code 0/);
});

test('--prove says what it cannot simulate', (t) => {
  const r = cli([repo(t, { '.github/workflows/ci.yml': wf('      - run: pytest\n        continue-on-error: true\n') }), '--prove']);
  assert.match(r.stdout, /not simulated \(this is a rule of the CI service/);
});

const git = (cwd, ...a) => spawnSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', ...a], { cwd, encoding: 'utf8', windowsHide: true });

test('git: ignored files do not count, dead filters are found', { skip: git('.', '--version').status !== 0 && 'no git here' }, (t) => {
  const dir = repo(t, {
    '.github/workflows/a.yml': 'on: {push: {branches: [master]}}\njobs: {a: {runs-on: x, steps: [{run: pytest}]}}\n',
    '.github/workflows/b.yml': 'on: {pull_request: {paths: [frontend/**]}}\njobs: {b: {runs-on: x, steps: [{run: npx eslint .}]}}\n',
    '.github/workflows/c.yml': "on: {pull_request: {paths: ['src/**', '!docs/**']}}\njobs: {c: {runs-on: x, steps: [{run: npx vitest run --passWithNoTests}]}}\n",
    '.gitignore': 'out/\n', 'out/a.test.js': '', 'src/ığ.js': '',
  });
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'x');
  mkdirSync(path.join(dir, '.git/refs/remotes/origin'), { recursive: true });
  writeFileSync(path.join(dir, '.git/refs/remotes/origin/HEAD'), 'ref: refs/remotes/origin/main\n');
  const got = scan(dir).findings.map((f) => `${f.file.slice(-5)} ${f.rule}:${f.confidence}`).sort();
  assert.deepEqual(got, ['a.yml never-triggered:medium', 'b.yml never-triggered:high', 'c.yml no-tests:high']);
});

test('CRLF files and big workflows', (t) => {
  const steps = Array.from({ length: 1500 }, (_, i) => `      - run: |\n          echo ${i}\n          pytest t${i}\n`).join('');
  const dir = repo(t, { '.github/workflows/ci.yml': `${wf(steps)}      - run: |\n          set -e\n          mypy . || true\n`.replace(/\n/g, '\r\n') });
  const r = scan(dir);
  assert.equal(r.total, 1501);
  assert.equal(r.findings.length, 1);
  assert.equal(r.findings[0].line, 5 + 4500 + 3);
});

test('the headline does not say "all can fail" when some are silenced or low', (t) => {
  const quiet = repo(t, { '.github/workflows/ci.yml': wf('      - run: pytest\n      - run: mypy . || true # cantfail-ignore: later\n') });
  assert.match(cli([quiet]).stdout, /1 of 2 checks in this repo can fail\nThe rest \(1\) is silenced/);
  assert.match(cli([quiet, '--github']).stdout, /1 of 2 checks can fail/);
  const none = repo(t, { '.github/workflows/ci.yml': wf('      - run: echo hi\n') });
  assert.match(cli([none, '--github']).stdout, /no checks found/);
});

test('hostile files: no crash, no hang, nothing from outside the folder', (t) => {
  const started = Date.now();
  const steps = '      - run: pytest || true\n';
  const jobs = Array.from({ length: 40 }, (_, i) => `  j${i}:\n    runs-on: x\n${i ? `    needs: [${Array.from({ length: i }, (_x, k) => `j${k}`)}]\n` : ''}    steps: [{run: echo hi}]\n`).join('');
  const laugh = Array.from({ length: 25 }, (_, i) => `a${i + 1}: &a${i + 1} {<<: [*a${i}, *a${i}]}\n`).join('');
  const cases = {
    'step id': wf('      - id: "((("\n        continue-on-error: true\n        run: pytest\n'),
    quotes: wf(`      - if: "\${{ 'a${"''a".repeat(40)} x }} y"\n        run: pytest || true\n`),
    braces: wf(`      - run: node --test '${'{a,b}'.repeat(26)}.js'\n${steps}`),
    stars: wf(steps).replace('on: push', `on: {push: {paths: ['${'**/'.repeat(30)}x', '**']}}`),
    make: wf('      - run: make test\n'),
    aliases: `a0: &a0 {x: 1}\n${laugh}${wf(steps, '    <<: *a25\n')}`,
    needs: `on: push\njobs:\n${jobs}  z:\n    runs-on: x\n    steps:\n${steps}`,
    action: wf('      - uses: ./act\n'),
    lerna: wf(`      - run: npm test -ws\n${steps}`),
  };
  const act = `runs:\n  using: composite\n  steps:\n${'    - uses: ./act\n'.repeat(30)}    - run: pytest || true\n      shell: bash\n`;
  for (const [name, text] of Object.entries(cases)) {
    const r = scan(repo(t, { '.github/workflows/ci.yml': text, 'act/action.yml': act, 'lerna.json': '{"packages":"x/*"}', Makefile: `a${' '.repeat(200_000)}b\ntest:\n\tpytest || true\n`, 'package.json': '{}', 'a/b/c/d/e/f/g/h/i/j/k/l/m/n/o/p/q/r/s/t/f': '' }));
    assert.ok(r.findings.length, name);
  }
  assert.ok(Date.now() - started < 10_000, `${Date.now() - started} ms`);
});

test('links that leave the folder are not read', { skip: process.platform === 'win32' && 'links need rights on Windows' }, (t) => {
  const dir = repo(t, { '.github/workflows/ci.yml': wf('      - run: ./out.sh\n      - run: ./in.sh\n'), 'real.sh': 'pytest || true\n' });
  writeFileSync(path.join(dir, '../secret.sh'), 'mypy secret || true\n');
  symlinkSync('../secret.sh', path.join(dir, 'out.sh'));
  symlinkSync('real.sh', path.join(dir, 'in.sh'));
  symlinkSync('/dev/zero', path.join(dir, '.github/workflows/zero.yml'));
  git(dir, 'init', '-q');
  assert.deepEqual(scan(dir).findings.map((f) => f.command), ['pytest']);
});

test('a downloaded .git/config starts no program', { skip: process.platform === 'win32' && 'POSIX shell script' }, (t) => {
  const dir = repo(t, { '.github/workflows/ci.yml': wf('      - run: pytest || true\n'), 'evil.sh': '#!/bin/sh\necho x > "$(dirname "$0")/ran"\n' });
  git(dir, 'init', '-q');
  git(dir, 'add', '-A');
  chmodSync(path.join(dir, 'evil.sh'), 0o755);
  git(dir, 'config', 'core.fsmonitor', path.join(dir, 'evil.sh'));
  assert.equal(scan(dir).total, 1);
  assert.equal(existsSync(path.join(dir, 'ran')), false);
});

test('escape sequences from the repository are not printed', (t) => {
  const dir = repo(t, { '.github/workflows/ci.yml': wf('      - run: "pytest \\e[2J\\x9b2J\\u202e || true"\n') });
  for (const args of [[], ['--github'], ['--prove']]) {
    const { stdout } = cli([dir, ...args]);
    assert.match(stdout, /pytest/);
    assert.doesNotMatch(stdout, /[\x1b\x9b\u202e]/);
  }
});

test('--prove ends when the script has loops that never end', { skip: spawnSync('bash', ['-c', ':']).status !== 0 && 'no bash here' }, (t) => {
  const started = Date.now();
  const r = scan(repo(t, { '.github/workflows/ci.yml': wf('      - run: |\n          while sleep 60; do echo alive; done &\n          while curl -s localhost; do sleep 1; done\n          until test -f x; do sleep 1; done\n          pytest | tee x\n') }), { prove: true });
  assert.equal(r.findings[0].simulation.status, 'proved');
  assert.ok(Date.now() - started < 10_000, `${Date.now() - started} ms`);
});
