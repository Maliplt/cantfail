import assert from 'node:assert/strict';
import test from 'node:test';
import { asCall, classify, unwrap } from '../src/commands.js';
import { commandName, judge } from '../src/shell/interp.js';
import { ShellSyntaxError, commands, parseShell } from '../src/shell/parse.js';

const words = (src) => [...commands(parseShell(src))].map((c) => c.words.map((w) => w.text).join(' ')).filter(Boolean);

test('parses what workflows contain', () => {
  assert.deepEqual(words('a && b || c; d & e | f'), ['a', 'b', 'c', 'd', 'e', 'f']);
  assert.deepEqual(words(`cat <<'EOF' > x\nif " ( oops\nEOF\nnpm test`), ['cat', 'npm test']);
  assert.deepEqual(words('cat <<-EOF\n\thi\n\tEOF\nnpm test'), ['cat', 'npm test']);
  assert.deepEqual(words('npm test \\\r\n  --ci # comment\r\necho don\\\'t'), ['npm test --ci', "echo don't"]);
  assert.deepEqual(words('if [[ $a == "b" && -f x ]]; then x; elif y; then z; else w; fi'), ['x', 'y', 'z', 'w']);
  assert.deepEqual(words('case "$x" in a|b) foo;; *) bar ;; esac'), ['foo', 'bar']);
  assert.deepEqual(words('a=(x y)\n(( i++ ))\nfor ((i=0;i<3;i++)); do foo; done'), ['foo']);
  assert.deepEqual(words("echo ${{ matrix.x == 'a' && 'b' }} && run"), ["echo ${{ matrix.x == 'a' && 'b' }}", 'run']);
  assert.deepEqual(words('X=$(foo "a)" \')\') echo "${y:-"q"}"'), ['echo ${y:-"q"}']);
  assert.deepEqual(words('echo a#b # c'), ['echo a#b']);
  assert.deepEqual(words('# only a comment'), []);
  assert.deepEqual(words(''), []);
});

test('keeps line numbers', () => {
  const list = [...commands(parseShell('a\n\nb <<E\nx\ny\nE\nc \\\n d\ne'))];
  assert.deepEqual(list.map((c) => c.line), [1, 3, 7, 9]);
});

test('throws its own error on broken scripts and never hangs', () => {
  for (const s of ['if x; then', '(', 'a "', "b '", 'a &&', 'fi', 'case x in', '$(', 'x | | y', '{ a;']) {
    assert.throws(() => parseShell(s), ShellSyntaxError, s);
  }
});

test('survives a huge script', () => {
  const ast = parseShell('echo hello world && true\n'.repeat(20000));
  assert.equal(ast.items.length, 20000);
});

const E = { errexit: true };
const P = { errexit: true, pipefail: true };
const N = {};
const verdict = (src, flags) => {
  const ast = parseShell(src);
  const r = judge(ast, [...commands(ast)].find((c) => commandName(c) === 'C'), flags);
  return r.rule ? `${r.verdict} ${r.rule}` : r.verdict;
};

for (const [src, flags, want] of [
  ['C', E, 'can'],
  ['C\nx', E, 'can'],
  ['C\nx', N, 'never no-errexit'],
  ['x\nC', N, 'can'],
  ['C || true', E, 'never or-true'],
  ['C || :', E, 'never or-true'],
  ['C || echo no', E, 'never or-true'],
  ['C || exit 0', E, 'never or-true'],
  ['C || exit 1', E, 'can'],
  ['C || { echo no; exit 1; }', E, 'can'],
  ['C || other', E, 'maybe'],
  ['C | tee log', E, 'never pipe-swallow'],
  ['C | tee log', P, 'can'],
  ['set -o pipefail\nC | tee log', E, 'can'],
  ['C | reporter', E, 'maybe'],
  ['C && echo ok\nx', E, 'never and-list-ignored'],
  ['C && echo ok', E, 'can'],
  ['cd a && C && cd ..\nx', E, 'never and-list-ignored'],
  ['(cd a && C)\nx', E, 'can'],
  ['if C; then echo ok; fi', E, 'never condition-ignored'],
  ['if C; then echo ok; else exit 1; fi', E, 'can'],
  ['if ! C; then exit 1; fi', E, 'can'],
  ['for i in 1 2 3; do C && break || sleep 5; done', E, 'never retry-loop'],
  ['for i in 1 2 3; do C && exit 0; sleep 5; done\nexit 1', E, 'can'],
  ['until C; do sleep 1; done', E, 'can'],
  ['set +e\nC\nrc=$?\nexit $rc', E, 'maybe'],
  ['set +e\nC\nset -e\nx', E, 'never no-errexit'],
  ['C || rc=$?\n[ "$rc" = 0 ]', E, 'maybe'],
  ['C || echo "failed=1" >> $GITHUB_OUTPUT', E, 'maybe'],
  ['C > out.txt || true\npython read.py out.txt', E, 'maybe'],
  ['C &\nwait', E, 'never background'],
  ['C &\npid=$!\nwait $pid', E, 'maybe'],
  ['! C\nx', E, 'never negated'],
  ['! C', E, 'can'],
  ['C; exit 0', N, 'never forced-exit-0'],
  ['. ./lib.sh\nC\nx', N, 'maybe'],
  ['f() { C; }\nf\nx', E, 'can'],
  ['f() { C; }\nf || true', E, 'never or-true'],
]) {
  test(`${JSON.stringify(src)} with ${flags === P ? 'bash -eo pipefail' : flags === E ? 'bash -e' : 'sh -c'}: ${want}`, () => assert.equal(verdict(src, flags), want));
}

test('knows checks from other commands', () => {
  const cat = (s) => classify(unwrap(s.split(' ')))?.category ?? null;
  for (const s of ['npx -y eslint@9 .', 'uv run --frozen ruff check', 'cargo +nightly fmt --all -- --check', 'prettier --check .', 'git diff --exit-code']) assert.equal(cat(s), 'lint', s);
  for (const s of ['python -m pytest', 'node --test', 'cross-env CI=1 jest', 'c8 node --test', 'go test ./...', 'timeout 60 bundle exec rspec', './gradlew test']) assert.equal(cat(s), 'test', s);
  for (const s of ['tsc --noEmit', 'mypy src']) assert.equal(cat(s), 'types', s);
  for (const s of ['docker rm -f x', 'kill 1', 'rm -rf x', 'eslint --version', 'npx playwright install', 'tsc --watch', 'ruff format .', 'prettier --write .', 'codecov', 'git diff', 'npm audit fix', 'xcodebuild -version', 'node build.js', 'node report.js --check-run', 'python ci/test_report.py']) assert.equal(cat(s), null, s);
});

test('follows package managers', () => {
  const call = (s) => { const c = asCall(unwrap(s.split(' '))); return c && [c.kind, c.names?.join(), c.scope, c.where].filter(Boolean).join(' '); };
  assert.equal(call('npm t'), 'npm test cwd');
  assert.equal(call('npm run lint --workspace=web'), 'npm lint pkg web');
  assert.equal(call('npm --prefix web run build'), 'npm build dir web');
  assert.equal(call('pnpm -r test'), 'npm test all');
  assert.equal(call('yarn workspace web lint'), 'npm lint pkg web');
  assert.equal(call('bun run check'), 'npm check cwd');
  assert.equal(call('turbo run test lint'), 'npm test,lint all');
  assert.equal(call('make -C src -j4 check'), 'make check dir src');
  for (const s of ['npm install', 'npm ci', 'yarn', 'yarn install', 'pnpm install', 'bun test', 'make -n test']) assert.equal(call(s), null, s);
});

test('a loop that never ends does not hide the rest of the script', () => {
  const rule = (src) => {
    const ast = parseShell(src);
    const v = judge(ast, [...commands(ast)].find((c) => c.words[0]?.text === 'pytest'), E);
    return `${v.verdict} ${v.rule ?? ''}`.trim();
  };
  assert.equal(rule('while sleep 60; do echo alive; done &\npytest | tee x'), 'never pipe-swallow');
  assert.equal(rule('while true; do sleep 9; done &\npytest'), 'can');
  assert.equal(rule('while curl -s localhost; do sleep 1; done\npytest || true'), 'never or-true');
  assert.equal(rule('while true; do sleep 9; done\npytest || true'), 'unreached');
});

test('killing the own shell is a failure', () => {
  const ast = parseShell('pytest || kill $$');
  assert.equal(judge(ast, [...commands(ast)][0], E).verdict, 'can');
});

test('commands named like object members', () => {
  for (const name of ['constructor', 'toString', '__proto__', 'valueOf']) assert.equal(classify([name, 'x']), null);
  assert.equal(classify(['babel-node', 'x.js']), null);
});
