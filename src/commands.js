// What does a command line do? Three answers matter here:
//   classify() - is it a check (test, lint, types, build, audit)?
//   asCall()   - does it hand over to something else in the repo
//                (npm script, shell script, make target)?
//   neither    - then we say nothing about it.

const strip = (w) => w.replace(/^.*[\\/](?=[^\\/]+$)/, '').replace(/\.(cmd|exe|ps1|bat)$/i, '');

/** Options of wrappers that take a value in the next word. */
const VALUE_FLAGS = {
  uv: ['--with', '--extra', '--group', '--python', '-p', '--package', '--directory', '--project', '--with-requirements', '--env-file', '--index', '--only-group', '--no-group', '--with-editable', '--resolution', '--no-extra'],
  npx: ['-p', '--package', '-c', '--call', '-w', '--workspace'],
  timeout: ['-k', '--kill-after', '-s', '--signal'],
  nice: ['-n'],
  sudo: ['-u', '-g', '-H'],
  xvfb: ['-s', '--server-args', '-n', '--server-num', '-e', '-f'],
  conda: ['-n', '--name', '-p', '--prefix'],
  poetry: ['-C', '--directory', '-P', '--project'],
  hatch: ['-e', '--env'],
  c8: ['-r', '--reporter', '-n', '--include', '-x', '--exclude', '--reports-dir', '-o', '--config', '-c', '--src', '--temp-directory'],
  dotenv: ['-e', '-v', '-f', '-c'],
  nix: ['--extra-experimental-features', '--accept-flake-config'],
  coverage: ['--source', '--omit', '--include', '--rcfile', '--data-file', '--context', '--concurrency'],
};

function skipFlags(w, i, valued = []) {
  while (i < w.length && w[i].startsWith('-')) {
    if (w[i] === '--') return i + 1;
    i += valued.includes(w[i]) ? 2 : 1;
  }
  return i;
}

const YARN_BUILTIN = new Set(['install', 'add', 'remove', 'up', 'upgrade', 'audit', 'npm', 'pack', 'publish', 'config', 'cache', 'dedupe', 'why', 'info', 'link', 'unlink', 'init', 'set', 'version', 'plugin', 'global', 'list', 'outdated', 'import', 'login', 'logout', 'generate-lock-entry', 'constraints', 'patch', 'stage', 'rebuild', 'check', 'create', 'autoclean', 'policies', 'tag', 'team', 'licenses', 'owner', 'unplug', 'bin', 'node', 'help']);
const PNPM_BUILTIN = new Set(['install', 'i', 'add', 'remove', 'rm', 'update', 'up', 'audit', 'publish', 'pack', 'config', 'store', 'why', 'list', 'ls', 'link', 'unlink', 'init', 'import', 'rebuild', 'rb', 'prune', 'fetch', 'patch', 'patch-commit', 'deploy', 'outdated', 'env', 'setup', 'root', 'bin', 'server', 'create', 'dedupe', 'licenses', 'login', 'version', 'whoami', 'approve-builds', 'self-update', 'dist-tag', 'cache', 'catalog', 'help', 'ci', 'sbom', 'runtime', 'view', 'info', 'pkg']);
const BUN_BUILTIN = new Set(['install', 'i', 'add', 'remove', 'rm', 'update', 'build', 'init', 'create', 'upgrade', 'pm', 'link', 'unlink', 'patch', 'outdated', 'publish', 'why', 'audit', 'info', 'repl', 'ci']);
const NPM_RUN = new Set(['run', 'run-script', 'rum', 'urn']);

/**
 * Peels wrappers such as `npx`, `sudo`, `uv run`, `timeout 60`.
 * @param {string[]} words
 * @returns {string[]}
 */
export function unwrap(words) {
  let w = words.slice();
  for (let guard = 0; guard < 12 && w.length; guard++) {
    const first = strip(w[0]);
    const rest = (i) => { w = w.slice(i); };
    switch (first) {
      case 'command': case 'builtin': case 'time': case 'nohup': case 'exec': case 'unbuffer': case 'catchsegv': case 'winpty': case 'chronic':
        if (w[1] === undefined || (first === 'command' && w[1].startsWith('-'))) return w;
        rest(skipFlags(w, 1)); continue;
      case 'sudo': rest(skipAssign(w, skipFlags(w, 1, VALUE_FLAGS.sudo))); continue;
      case 'env': case 'cross-env': case 'cross-env-shell': {
        const i = skipAssign(w, skipFlags(w, 1, ['-u', '-C']));
        if (i >= w.length) return w;
        rest(i); continue;
      }
      case 'nice': case 'ionice': rest(skipFlags(w, 1, VALUE_FLAGS.nice)); continue;
      case 'stdbuf': case 'setsid': rest(skipFlags(w, 1)); continue;
      case 'timeout': case 'gtimeout': rest(skipFlags(w, 1, VALUE_FLAGS.timeout) + 1); continue;
      case 'xvfb-run': case 'xvfb-maybe': case 'dbus-run-session': rest(skipFlags(w, 1, VALUE_FLAGS.xvfb)); continue;
      case 'dotenv': case 'dotenvx': case 'doppler': case 'op': case 'infisical': {
        const i = w.indexOf('--');
        if (i < 0) {
          if (first !== 'dotenv') return w;
          rest(skipFlags(w, 1, VALUE_FLAGS.dotenv));
        } else rest(i + 1);
        continue;
      }
      case 'npx': case 'bunx': case 'pnpx': case 'uvx': {
        const i = skipFlags(w, 1, first === 'uvx' ? VALUE_FLAGS.uv : VALUE_FLAGS.npx);
        if (i >= w.length) return w;
        rest(i);
        w[0] = unversion(w[0]);
        continue;
      }
      case 'npm':
        if (w[1] === 'exec' || w[1] === 'x') { rest(skipFlags(w, 2, VALUE_FLAGS.npx)); if (w.length) w[0] = unversion(w[0]); continue; }
        return w;
      case 'bun':
        if (w[1] === 'x') { rest(skipFlags(w, 2)); if (w.length) w[0] = unversion(w[0]); continue; }
        return w;
      case 'yarn': case 'pnpm': case 'corepack': {
        if (first === 'corepack') { rest(1); continue; }
        const i = skipFlags(w, 1, ['--cwd', '-C', '--dir', '--filter', '-F']);
        if (['exec', 'dlx'].includes(w[i])) { rest(skipFlags(w, i + 1, ['-p', '--package'])); if (w.length) w[0] = unversion(w[0]); continue; }
        return w;
      }
      case 'uv': case 'rye': case 'pdm': case 'pipenv': case 'poetry': case 'hatch': case 'pixi': {
        const i = skipFlags(w, 1, [...VALUE_FLAGS.uv, ...VALUE_FLAGS.poetry, ...VALUE_FLAGS.hatch]);
        if (w[i] === 'tool' && w[i + 1] === 'run') { rest(skipFlags(w, i + 2, VALUE_FLAGS.uv)); if (w.length) w[0] = unversion(w[0]); continue; }
        if (w[i] !== 'run') return w;
        const j = skipFlags(w, i + 1, [...VALUE_FLAGS.uv, '-e', '--environment']);
        if (j >= w.length) return w;
        rest(j);
        continue;
      }
      case 'pipx': case 'conda': case 'mamba': case 'micromamba': {
        if (w[1] !== 'run') return w;
        rest(skipFlags(w, 2, VALUE_FLAGS.conda)); continue;
      }
      case 'bundle': {
        if (w[1] !== 'exec') return w;
        rest(2); continue;
      }
      case 'coverage': {
        if (w[1] !== 'run') return w;
        const i = w.indexOf('-m');
        if (i > 0) rest(i + 1);
        else rest(skipFlags(w, 2, VALUE_FLAGS.coverage));
        continue;
      }
      case 'c8': case 'nyc': case 'nyc-dev': {
        const i = skipFlags(w, 1, VALUE_FLAGS.c8);
        if (i >= w.length || ['report', 'check-coverage', 'merge'].includes(w[i])) return w;
        rest(i); continue;
      }
      case 'mise': case 'nix': case 'devbox': case 'direnv': case 'flox': {
        let i = w.indexOf('--');
        if (i < 0) i = w.findIndex((x) => x === '-c' || x === '--command');
        if (i < 0 || i + 1 >= w.length) return w;
        rest(i + 1); continue;
      }
      case 'xargs': case 'parallel': {
        const i = skipFlags(w, 1, ['-n', '-P', '-I', '-L', '-d', '-a', '-s', '-E', '-j', '--max-args', '--max-procs', '--replace', '--jobs']);
        if (i >= w.length) return w;
        rest(i); continue;
      }
      case 'retry': case 'nick-fields': {
        const i = w.indexOf('--');
        if (i < 0) return w;
        rest(i + 1); continue;
      }
      default:
    }
    if (/^python[\d.]*$|^py$/.test(first)) {
      const m = w.findIndex((x, i) => i > 0 && x === '-m');
      if (m > 0 && w[m + 1] && w.slice(1, m).every((x) => x.startsWith('-'))) { rest(m + 1); continue; }
      return w;
    }
    return w;
  }
  return w;
}

function skipAssign(w, i) {
  while (i < w.length && /^[A-Za-z_]\w*=/.test(w[i])) i++;
  if (w[i] === '--') i++;
  return i;
}

const unversion = (n) => n.replace(/(?!^)@[^/]*$/, '');

/**
 * @typedef {object} Call
 * @property {'npm'|'script'|'make'|'inline'} kind
 * @property {string[]} [names] npm scripts or make targets
 * @property {'cwd'|'all'|'dir'|'pkg'} [scope]
 * @property {string} [where] directory or package name
 * @property {boolean} [ifPresent]
 * @property {string} [path]
 * @property {string} [code]
 * @property {{shell: string, errexit: boolean, pipefail: boolean}} [frame]
 * @property {boolean} [direct] script started by its own shebang
 */

/** @param {string[]} words already unwrapped @returns {Call|null} */
export function asCall(words) {
  const w = words;
  if (!w.length) return null;
  const c = strip(w[0]);
  if (c === 'npm') {
    let i = 1;
    const o = { scope: 'cwd', ifPresent: false };
    let run = false;
    const names = [];
    for (; i < w.length; i++) {
      const x = w[i];
      if (x === '--') break;
      if (x === '-w' || x === '--workspace') { o.scope = 'pkg'; o.where = w[++i]; continue; }
      if (x.startsWith('--workspace=') || x.startsWith('-w=')) { o.scope = 'pkg'; o.where = x.split('=')[1]; continue; }
      if (x === '--workspaces' || x === '-ws' || x === '--ws') { o.scope = 'all'; continue; }
      if (x === '--prefix' || x === '-C') { o.scope = 'dir'; o.where = w[++i]; continue; }
      if (x.startsWith('--prefix=')) { o.scope = 'dir'; o.where = x.slice(9); continue; }
      if (x === '--if-present') { o.ifPresent = true; continue; }
      if (x.startsWith('-')) continue;
      if (!run && !names.length) {
        if (NPM_RUN.has(x)) { run = true; continue; }
        if (['test', 't', 'tst'].includes(x)) { names.push('test'); continue; }
        return null;
      }
      if (run && !names.length) names.push(x);
    }
    return names.length ? { kind: 'npm', names, ...o } : null;
  }
  if (c === 'yarn') {
    let i = 1;
    const o = { scope: 'cwd', ifPresent: false };
    for (; w[i]?.startsWith('-'); i++) {
      if (w[i] === '--cwd') { o.scope = 'dir'; o.where = w[++i]; }
      else if (w[i].startsWith('--cwd=')) { o.scope = 'dir'; o.where = w[i].slice(6); }
    }
    if (w[i] === 'workspace') { o.scope = 'pkg'; o.where = w[i + 1]; i += 2; }
    else if (w[i] === 'workspaces') {
      o.scope = 'all';
      i++;
      if (w[i] === 'foreach') i = skipFlags(w, i + 1, ['--from', '--include', '--exclude', '-j', '--jobs', '--since']);
      if (w[i] !== 'run') return null;
    }
    const explicit = w[i] === 'run';
    if (explicit) i = skipFlags(w, i + 1);
    const n = w[i];
    if (!n || (!explicit && YARN_BUILTIN.has(n))) return null;
    return { kind: 'npm', names: [n], bin: w.slice(i), ...o };
  }
  if (c === 'pnpm') {
    let i = 1;
    const o = { scope: 'cwd', ifPresent: false };
    let run = false;
    for (; i < w.length; i++) {
      const x = w[i];
      if (x === '-r' || x === '--recursive') { o.scope = 'all'; continue; }
      if (x === '--filter' || x === '-F' || x.startsWith('--filter=')) {
        const v = x.startsWith('--filter=') ? x.slice(9) : w[++i];
        // One plain package name is clear; patterns and several filters are not.
        if (o.where !== undefined || !/^[@\w./-]+$/.test(v ?? '') || /\.\.\./.test(v)) o.filtered = true;
        o.scope = 'pkg';
        o.where = v;
        continue;
      }
      if (x === '-C' || x === '--dir') { o.scope = 'dir'; o.where = w[++i]; continue; }
      if (x === '-w' || x === '--workspace-root') { o.scope = 'root'; continue; }
      if (x === '--if-present') { o.ifPresent = true; continue; }
      if (x.startsWith('-')) { if (/^--(workspace-concurrency|reporter|loglevel)$/.test(x)) i++; continue; }
      if (!run && x === 'run') { run = true; continue; }
      if (!run && x === 'recursive') { o.scope = 'all'; continue; }
      if (!run && (x === 't' || x === 'tst')) return { kind: 'npm', names: ['test'], ...o };
      if (!run && PNPM_BUILTIN.has(x)) return null;
      return { kind: 'npm', names: [x], bin: w.slice(i), ...o, ifPresent: o.ifPresent || w.slice(i).includes('--if-present') };
    }
    return null;
  }
  if (c === 'bun') {
    let i = 1;
    const o = { scope: 'cwd', ifPresent: false };
    for (; w[i]?.startsWith('-'); i++) {
      if (w[i] === '--cwd') { o.scope = 'dir'; o.where = w[++i]; }
      else if (w[i] === '--filter' || w[i] === '-F') { o.scope = 'pkg'; o.where = w[++i]; }
    }
    if (w[i] === 'run') {
      i++;
      for (; w[i]?.startsWith('-'); i++) if (w[i] === '--filter' || w[i] === '-F') { o.scope = 'pkg'; o.where = w[++i]; }
    } else if (!w[i] || BUN_BUILTIN.has(w[i]) || w[i] === 'test') return null;
    if (!w[i] || /[./]/.test(w[i])) return null;
    return { kind: 'npm', names: [w[i]], bin: w.slice(i), ...o };
  }
  if (c === 'turbo' || c === 'lerna' || c === 'wsrun') {
    const TURBO_FLAGS = ['--filter', '-F', '--scope', '--since', '--ignore', '--concurrency', '--cache-dir', '--cwd'];
    let i = skipFlags(w, 1, TURBO_FLAGS);
    let filtered = w.slice(1, i).some((x) => /^(-F|--(filter|scope|since|ignore|affected))/.test(x));
    const names = [];
    if (w[i] === 'run' || w[i] === 'run-script') i++;
    else if (c !== 'turbo') return null;
    for (; i < w.length && w[i] !== '--'; i++) {
      if (/^(--filter|-F|--scope|--since|--ignore)$/.test(w[i])) { i++; filtered = true; continue; }
      if (/^--(filter|scope|since|affected)/.test(w[i])) filtered = true;
      if (/^--(concurrency|cache-dir|log-order|output-logs|cache|env-mode|token|team|api)$/.test(w[i])) { i++; continue; }
      if (!w[i].startsWith('-')) names.push(unversion(w[i]));
    }
    if (['prune', 'login', 'link', 'ls', 'query', 'daemon', 'gen', 'generate', 'telemetry', 'scan'].includes(names[0])) return null;
    return names.length ? { kind: 'npm', names, scope: 'all', filtered, runner: c } : null;
  }
  if (['run-s', 'run-p', 'npm-run-all', 'npm-run-all2', 'run-z', 'npm-parallel', 'npm-sequential'].includes(c)) {
    const names = [];
    for (let i = 1; i < w.length; i++) {
      if (w[i] === '--') break;
      if (/^(--max-parallel|-j|--jobs)$/.test(w[i])) { i++; continue; }
      if (!w[i].startsWith('-')) names.push(...w[i].split(/\s+/).slice(0, 1));
    }
    return names.length ? { kind: 'npm', names, scope: 'cwd', glob: true } : null;
  }
  if (c === 'concurrently' || c === 'conc') {
    const codes = [];
    for (let i = 1; i < w.length; i++) {
      if (/^(-n|--names|-c|--prefix-colors|-p|--prefix|-m|--max-processes|-s|--success|--restart-tries|--restart-after|--kill-signal|--timestamp-format|-l|--prefix-length)$/.test(w[i])) { i++; continue; }
      if (w[i].startsWith('-')) continue;
      codes.push(w[i].replace(/^(npm|yarn|pnpm|bun):(\S+)/, '$1 run $2'));
    }
    return codes.length && !codes.some((x) => x.includes('*')) ? { kind: 'inline', code: codes.join(' && '), frame: { shell: 'sh', errexit: false, pipefail: false } } : null;
  }
  if (c === 'make' || c === 'gmake' || c === 'mingw32-make') {
    const names = [];
    const o = { scope: 'cwd', ignoreErrors: false };
    for (let i = 1; i < w.length; i++) {
      const x = w[i];
      if (x === '-C' || x === '--directory') { o.scope = 'dir'; o.where = w[++i]; }
      else if (/^-C./.test(x)) { o.scope = 'dir'; o.where = x.slice(2); }
      else if (x === '-f' || x === '--file') o.file = w[++i];
      else if (x === '-j' || x === '-l') { if (/^\d+$/.test(w[i + 1] ?? '')) i++; }
      else if (x === '-o' || x === '-W') i++;
      else if (x === '-i' || x === '--ignore-errors') o.ignoreErrors = true;
      else if (/^-[a-zA-Z]*n|^--(dry-run|just-print|recon)$/.test(x)) return null;
      else if (x.startsWith('-') || /^[A-Za-z_][\w.]*[:+?]?=/.test(x)) continue;
      else names.push(x);
    }
    return { kind: 'make', names, ...o };
  }
  if (['bash', 'sh', 'zsh', 'dash', 'ksh'].includes(c)) {
    const frame = { shell: c === 'bash' || c === 'zsh' ? 'bash' : 'sh', errexit: false, pipefail: false };
    let code = false;
    let i = 1;
    for (; i < w.length && /^[-+]/.test(w[i]); i++) {
      if (w[i].startsWith('--')) continue;
      if (w[i].includes('e')) frame.errexit = true;
      if (w[i].includes('c')) code = true;
      if (w[i].includes('n')) return null;
      if (w[i].includes('o')) {
        i++;
        if (w[i] === 'errexit') frame.errexit = true;
        if (w[i] === 'pipefail') frame.pipefail = true;
      }
    }
    if (!w[i]) return null;
    if (code) return { kind: 'inline', code: w[i], frame };
    return { kind: 'script', path: w[i], frame };
  }
  if (/^\.{0,2}[\\/]?[\w.@-]+(?:[\\/][\w.@-]+)*$/.test(w[0]) && (/[\\/]/.test(w[0]) || /\.(sh|bash)$/.test(w[0]))) {
    return { kind: 'script', path: w[0], direct: true };
  }
  return null;
}

const NAME_CATS = [
  [/^(?:.*[:_-])?(?:e2e|test|tests|testing|spec|specs|unit|integration|unittest|jest|vitest|mocha|pytest|playwright|cypress|smoke|regression)(?:[:_.-].*)?$/i, 'test'],
  [/^(?:.*[:_-])?(?:lint|linting|eslint|prettier|stylelint|biome|oxlint|tslint|fmt-check|fmtcheck|format[:_-]?check|check[:_-]?(?:format|formatting|fmt|style)|style|ruff|flake8|clippy|rubocop|shellcheck|knip|codestyle|cs)(?:[:_.-].*)?$/i, 'lint'],
  [/^(?:.*[:_-])?(?:types?[:_-]?checks?|check[:_-]?types?|types|tsc|ts[:_-]?check|mypy|pyright|typing)(?:[:_.-].*)?$/i, 'types'],
  [/^(?:.*[:_-])?(?:audit|security)(?:[:_.-].*)?$/i, 'audit'],
  [/^(?:check|checks|verify|validate|validation|ci|qa|precommit|pre-commit)(?:[:_.-].*)?$/i, 'check'],
  [/^(?:build|compile|dist|bundle)(?:[:_.-].*)?$/i, 'build'],
];

/** Guesses the kind of a script or make target from its name. */
export function nameCategory(name) {
  if (/(?:^|[:_-])(?:watch|dev|serve|server|start|fix|write|update|setup|install|clean|report|debug|ui|open|deps|prepare|teardown|up|down|publish|deploy|release|coverage-report|bench|benchmark|docker|image|push|generate|gen|data|fixtures?|upload|notify|comment|badge|stats|list|log|logs|prewarm|warmup|cache|matrix|config)(?:$|[:_-])/i.test(name)) return null;
  if (/(?:test|lint|check|e2e|spec).*[:_-](?:build|compile|tools|image|env)$/i.test(name)) return null; // builds what a check needs
  for (const [re, cat] of NAME_CATS) if (re.test(name)) return cat;
  return null;
}

const FIXER = /^(--fix|--fix-only|--write|-w|--unsafe-fixes|--autofix|--auto-correct|--autocorrect|-A|-a|--auto-correct-all|--update-snapshots?|--updateSnapshot|--update|-u|--snapshot-update|--in-place|-i|--apply|--apply-unsafe|--inplace|--allow-dirty)$/;

const TOOL = {
  // tests
  jest: 'test', vitest: 'test', mocha: 'test', ava: 'test', tap: 'test', tape: 'test', jasmine: 'test', karma: 'test', uvu: 'test', wtr: 'test', 'web-test-runner': 'test', tsd: 'types', borp: 'test', 'c8-check': 'test', qunit: 'test',
  pytest: 'test', 'py.test': 'test', tox: 'test', nox: 'test', unittest: 'test', nose2: 'test', nosetests: 'test', stestr: 'test', doctest: 'test',
  rspec: 'test', phpunit: 'test', pest: 'test', paratest: 'test', bats: 'test', ctest: 'test', busted: 'test', nextest: 'test', testem: 'test', cucumber: 'test', 'cucumber-js': 'test', behave: 'test', gotestsum: 'test', ginkgo: 'test', maestro: 'test', detox: 'test',
  // linters and formatters
  eslint: 'lint', oxlint: 'lint', stylelint: 'lint', standard: 'lint', xo: 'lint', tslint: 'lint', jshint: 'lint', 'markdownlint-cli2': 'lint', markdownlint: 'lint', publint: 'lint', attw: 'lint', knip: 'lint', depcheck: 'lint', cspell: 'lint', commitlint: 'lint', 'size-limit': 'lint', bundlesize: 'lint', madge: 'lint', jscpd: 'lint', secretlint: 'lint', sherif: 'lint', syncpack: 'lint', 'lint-staged': 'lint', textlint: 'lint', 'ls-lint': 'lint', htmlhint: 'lint', 'type-coverage': 'types',
  flake8: 'lint', pylint: 'lint', bandit: 'lint', pydocstyle: 'lint', pycodestyle: 'lint', pyflakes: 'lint', vulture: 'lint', yamllint: 'lint', codespell: 'lint', typos: 'lint', djlint: 'lint', doc8: 'lint', interrogate: 'lint', refurb: 'lint', 'lint-imports': 'lint', deptry: 'lint', zizmor: 'lint', actionlint: 'lint',
  shellcheck: 'lint', hadolint: 'lint', 'golangci-lint': 'lint', staticcheck: 'lint', revive: 'lint', golint: 'lint', errcheck: 'lint', rubocop: 'lint', standardrb: 'lint', erb_lint: 'lint', reek: 'lint', phpstan: 'types', psalm: 'types', phpcs: 'lint', phan: 'lint', phpmd: 'lint', ktlint: 'lint', detekt: 'lint', swiftlint: 'lint', swiftformat: 'lint', tflint: 'lint', checkov: 'lint', tfsec: 'lint', kubeconform: 'lint', kubeval: 'lint', 'ansible-lint': 'lint', sqlfluff: 'lint', cppcheck: 'lint', cpplint: 'lint', luacheck: 'lint', selene: 'lint', credo: 'lint', twine: null,
  // types
  tsc: 'types', 'vue-tsc': 'types', 'svelte-check': 'types', tsgo: 'types', mypy: 'types', dmypy: 'types', pyright: 'types', basedpyright: 'types', pytype: 'types', pyre: 'types', srb: 'types', flow: 'types', ty: 'types',
  // builds
  webpack: 'build', rollup: 'build', tsup: 'build', tsdown: 'build', unbuild: 'build', esbuild: 'build', parcel: 'build', microbundle: 'build', xcodebuild: 'build', msbuild: 'build', ninja: 'build', gulp: 'build', grunt: 'build',
  // audits
  'pip-audit': 'audit', safety: 'audit', snyk: 'audit', 'osv-scanner': 'audit', govulncheck: 'audit', 'bundler-audit': 'audit', brakeman: 'audit', gitleaks: 'audit', 'audit-ci': 'audit', 'better-npm-audit': 'audit',
};

/** Tools with subcommands: [regexp on the rest of the line, category]. First match wins. */
const SUB = {
  playwright: [[/^test\b/, 'test']],
  cypress: [[/^run\b/, 'test']],
  'start-server-and-test': [[/./, 'test']],
  node: [[/(?:^|\s)--test\b(?!-)/, 'test'], [/^(?:-\S+\s+)*(?:--check|-c)\s/, 'lint'], [/\s--check$/, 'lint']],
  tsx: [[/(?:^|\s)--test\b(?!-)/, 'test']],
  bun: [[/^test\b/, 'test'], [/^audit\b/, 'audit'], [/^build\b/, 'build']],
  deno: [[/^test\b/, 'test'], [/^lint\b/, 'lint'], [/^fmt\b.*--check/, 'lint'], [/^check\b/, 'types'], [/^task (test|lint|check)\b/, 'test']],
  prettier: [[/(?:^|\s)(-c|--check|-l|--list-different)\b/, 'lint']],
  biome: [[/^(ci|check|lint|format)\b/, 'lint']],
  dprint: [[/^check\b/, 'lint']],
  ng: [[/^test\b/, 'test'], [/^lint\b/, 'lint'], [/^build\b/, 'build'], [/^e2e\b/, 'test']],
  nx: [[/^(affected|run-many)\b.*(-t|--targets?)[= ]\S*(test|e2e)/, 'test'], [/^(affected|run-many)\b.*(-t|--targets?)[= ]\S*lint/, 'lint'], [/^(affected|run-many)\b.*(-t|--targets?)[= ]\S*(typecheck|build|check)/, 'build'], [/^(test|e2e)\b/, 'test'], [/^lint\b/, 'lint'], [/^build\b/, 'build'], [/^run \S+:test/, 'test'], [/^run \S+:lint/, 'lint'], [/^run \S+:build/, 'build'], [/^format:check/, 'lint']],
  vite: [[/^build\b/, 'build']],
  next: [[/^build\b/, 'build'], [/^lint\b/, 'lint']],
  nuxt: [[/^build\b/, 'build'], [/^typecheck\b/, 'types']],
  nuxi: [[/^build\b/, 'build'], [/^typecheck\b/, 'types']],
  astro: [[/^build\b/, 'build'], [/^check\b/, 'types']],
  hardhat: [[/^test\b/, 'test'], [/^compile\b/, 'build']],
  forge: [[/^test\b/, 'test'], [/^build\b/, 'build'], [/^fmt\b.*--check/, 'lint']],
  jsr: [], changeset: [],
  npm: [[/^audit\b(?!\s+(fix|signatures))/, 'audit'], [/^audit signatures/, 'audit']],
  pnpm: [[/^(?:-\S+ )*audit\b(?! --fix)/, 'audit']],
  yarn: [[/^audit\b/, 'audit'], [/^npm audit\b/, 'audit'], [/^constraints\b(?!.*--fix)/, 'lint'], [/^dedupe --check/, 'lint']],
  go: [[/^test\b.*\s-c(\s|$)/, null], [/^test\b/, 'test'], [/^vet\b/, 'lint'], [/^build\b/, 'build'], [/^run \S*(golangci-lint|staticcheck|govulncheck)/, 'lint'], [/^mod verify/, 'audit'], [/^mod tidy.*-diff/, 'lint']],
  cargo: [[/llvm-cov (report|clean|show-env)/, null], [/^(\+\S+ )?(test|nextest|t|miri|hack.*test|llvm-cov)\b/, 'test'], [/^(\+\S+ )?clippy\b/, 'lint'], [/^(\+\S+ )?fmt\b.*--check/, 'lint'], [/^(\+\S+ )?(build|check|b|c|hack|rustc|doc|rustdoc)\b/, 'build'], [/^(\+\S+ )?(audit|deny)\b/, 'audit'], [/^(\+\S+ )?(semver-checks|machete|udeps|shear)\b/, 'lint']],
  ruff: [[/^format\b.*(--check|--diff)/, 'lint'], [/^format\b/, null], [/./, 'lint']],
  black: [[/(^|\s)--check\b/, 'lint']],
  isort: [[/(^|\s)(--check|--check-only|-c)\b/, 'lint']],
  yapf: [[/(^|\s)(--diff|-d)\b/, 'lint']],
  pre_commit: [[/^run\b/, 'lint']],
  'pre-commit': [[/^run\b/, 'lint']],
  prek: [[/^run\b/, 'lint']],
  semgrep: [[/^test\b|--(validate|test)\b/, 'lint'], [/^(ci|scan)\b|--config/, 'audit']],
  trivy: [[/--exit-code[= ][1-9]/, 'audit']],
  manage: [[/^test\b/, 'test']],
  mvn: [[/\b(test|verify|integration-test)\b/, 'test'], [/\b(package|install|compile)\b/, 'build'], [/\b(checkstyle|spotless|spotbugs|pmd):check\b/, 'lint']],
  mvnw: [[/\b(test|verify|integration-test)\b/, 'test'], [/\b(package|install|compile)\b/, 'build'], [/\b(checkstyle|spotless|spotbugs|pmd):check\b/, 'lint']],
  gradle: [[/\b\w*(test|Test|check)\b/, 'test'], [/\b(build|assemble\w*)\b/, 'build'], [/\b(lint|detekt|ktlint)\w*/, 'lint']],
  gradlew: [[/\b\w*(test|Test|check)\b/, 'test'], [/\b(build|assemble\w*)\b/, 'build'], [/\b(lint|detekt|ktlint|spotlessCheck)\w*/, 'lint']],
  dotnet: [[/^test\b/, 'test'], [/^build\b/, 'build'], [/^format\b.*--verify-no-changes/, 'lint']],
  swift: [[/^test\b/, 'test'], [/^build\b/, 'build']],
  flutter: [[/^test\b/, 'test'], [/^analyze\b/, 'lint'], [/^build\b/, 'build']],
  dart: [[/^test\b/, 'test'], [/^analyze\b/, 'lint'], [/^format\b.*--set-exit-if-changed/, 'lint']],
  mix: [[/^test\b/, 'test'], [/^(credo|dialyzer)\b/, 'lint'], [/^format\b.*--check/, 'lint'], [/^compile\b/, 'build']],
  rake: [[/^(\S+ )?(test|spec)\b/, 'test'], [/^rubocop\b/, 'lint']],
  rails: [[/^test\b/, 'test']],
  composer: [[/^(run |run-script )?(test|phpunit)\b/, 'test'], [/^(run |run-script )?(lint|phpstan|cs)\b/, 'lint'], [/^validate\b/, 'lint'], [/^audit\b/, 'audit']],
  artisan: [[/^test\b/, 'test']],
  zig: [[/^(build )?test\b/, 'test'], [/^build\b/, 'build'], [/^fmt\b.*--check/, 'lint']],
  stack: [[/^test\b/, 'test'], [/^build\b/, 'build']],
  cabal: [[/^(v2-)?test\b/, 'test'], [/^(v2-)?build\b/, 'build']],
  sbt: [[/test/i, 'test']],
  lein: [[/^test\b/, 'test']],
  meson: [[/^test\b/, 'test'], [/^compile\b/, 'build']],
  bazel: [[/^test\b/, 'test'], [/^build\b/, 'build']],
  bazelisk: [[/^test\b/, 'test'], [/^build\b/, 'build']],
  cmake: [[/--build\b/, 'build']],
  terraform: [[/^(\S+ )?validate\b/, 'lint'], [/^(\S+ )?fmt\b.*-check/, 'lint'], [/^test\b/, 'test']],
  tofu: [[/^(\S+ )?validate\b/, 'lint'], [/^(\S+ )?fmt\b.*-check/, 'lint']],
  helm: [[/^lint\b/, 'lint']],
  buf: [[/^(lint|breaking)\b/, 'lint'], [/^format\b.*(--exit-code|-d)/, 'lint']],
  'clang-format': [[/(--dry-run|-n)\b.*(-Werror|--Werror)|(-Werror|--Werror).*(--dry-run|-n)\b/, 'lint']],
  gem: [[/^build\b/, 'build']],
  git: [[/^diff\b.*(--exit-code|--quiet|--check)\b/, 'lint'], [/^clang-format\b.*--diff/, 'lint']],
  just: [[/./, 'NAME']],
  task: [[/./, 'NAME']],
  hatch: [[/^test\b/, 'test'], [/^fmt\b.*--check/, 'lint'], [/^build\b/, 'build']],
  bundle: [[/^audit\b/, 'audit']],
  docker: [[/^(buildx )?build\b/, 'build']],
  twine: [[/^check\b/, 'lint']],
};

/**
 * @param {string[]} words already unwrapped
 * @returns {{category: string, fixer: boolean}|null}
 */
export function classify(words) {
  if (!words.length) return null;
  let name = strip(words[0]);
  let rest = words.slice(1);
  if (/^python[\d.]*$|^py$/.test(name)) {
    const i = rest.findIndex((x) => !x.startsWith('-'));
    const file = rest[i];
    if (!file) return null;
    if (/(^|\/)manage\.py$/.test(file)) { name = 'manage'; rest = rest.slice(i + 1); }
    else if (/(^|\/)(run_?tests?|tests?|test_\w+)\.py$/.test(file) && !/report|data|util|gen|result|time|summary/i.test(file.replace(/^.*\//, ''))) return { category: 'test', fixer: false };
    else return null;
  }
  if (name === 'php' && /(^|\/)artisan$/.test(rest[0] ?? '')) { name = 'artisan'; rest = rest.slice(1); }
  if (name === 'php' && rest[0]) { name = strip(rest[0]); rest = rest.slice(1); }
  if (['node', 'tsx', 'ts-node', 'babel-node'].includes(name) && !SUB[name]?.some(([re]) => re.test(rest.join(' ')))) {
    const f = rest.find((x) => !x.startsWith('-'));
    if (f && /(^|\/)(node_modules\/)/.test(f)) { name = strip(f).replace(/\.[cm]?js$/, ''); rest = rest.slice(rest.indexOf(f) + 1); }
    else if (f && /(^|[\\/])(test|tests|run-?tests?|spec)([\\/](index|run|all|test|main)\.[cm]?[jt]s|\.[cm]?[jt]s|)$/i.test(f)) return { category: 'test', fixer: false };
    else return null;
  }
  const line = rest.join(' ');
  if (/(^|\s)(--help|--?version|-showsdks|-list|--list|--init|--showConfig|--listFiles(Only)?|--print-config|--list-tests|--listTests|--collect-only|--co|install-browsers|--no-run)(\s|$)/.test(line) || /^(-v|-V|-h|version|help|list|install|download|init|cache|clean|completion)(\s|$)/.test(line)) return null;
  const dry = name === 'make' ? null : undefined;
  if (dry === null) return null;
  const fixer = rest.some((x) => FIXER.test(x)) && !['pytest', 'tsc', 'black', 'git', 'docker', 'mvn', 'mvnw', 'prove', 'tsup', 'go', 'gradlew', 'gradle'].includes(name) || /(^|\s)--(store-durations|snapshot-update|update-goldens|accept|bless)\b/.test(line);
  const subs = Object.hasOwn(SUB, name) ? SUB[name] : null;
  if (subs) {
    for (const [re, cat] of subs) {
      if (re.test(line)) {
        if (cat === 'NAME') {
          const target = rest.find((x) => !x.startsWith('-') && !x.includes('='));
          const c = target && nameCategory(target);
          return c ? { category: c, fixer } : null;
        }
        return cat ? { category: cat, fixer } : null;
      }
    }
    if (!Object.hasOwn(TOOL, name)) return null;
  }
  const cat = Object.hasOwn(TOOL, name) ? TOOL[name] : null;
  if (!cat) return null;
  if (['webpack', 'rollup', 'gulp', 'grunt', 'tsc', 'vitest', 'jest', 'tsup', 'esbuild', 'karma'].includes(name) && /(^|\s)(--watch|-w|watch|serve|dev|--serve|--ui)(\s|$)/.test(line)) return null;
  return { category: cat, fixer };
}

/** Is this a tool we know, whatever the subcommand? */
export const isKnownTool = (name) => Object.hasOwn(TOOL, strip(name)) || Object.hasOwn(SUB, strip(name));

/** GitHub Actions (uses:) that are checks themselves. */
export const CHECK_ACTIONS = [
  [/^golangci\/golangci-lint-action@/, 'lint'],
  [/^(super-linter|github)\/super-linter(\/slim)?@/, 'lint'],
  [/^oxsecurity\/megalinter/, 'lint'],
  [/^pre-commit\/action@/, 'lint'],
  [/^crate-ci\/typos@/, 'lint'],
  [/^cypress-io\/github-action@/, 'test'],
  [/^actions\/dependency-review-action@/, 'audit'],
  [/^wagoid\/commitlint-github-action@/, 'lint'],
  [/^amannn\/action-semantic-pull-request@/, 'lint'],
  [/^ludeeus\/action-shellcheck@/, 'lint'],
  [/^hadolint\/hadolint-action@/, 'lint'],
  [/^(astral-sh|chartboost)\/ruff-action@/, 'lint'],
  [/^psf\/black@/, 'lint'],
  [/^isort\/isort-action@/, 'lint'],
  [/^streetsidesoftware\/cspell-action@/, 'lint'],
  [/^codespell-project\/actions-codespell@/, 'lint'],
  [/^DavidAnson\/markdownlint-cli2-action@/i, 'lint'],
  [/^EmbarkStudios\/cargo-deny-action@/, 'audit'],
  [/^rustsec\/audit-check@/i, 'audit'],
  [/^obi1kenobi\/cargo-semver-checks-action@/, 'lint'],
  [/^pypa\/gh-action-pip-audit@/, 'audit'],
  [/^jakebailey\/pyright-action@/, 'types'],
  [/^lycheeverse\/lychee-action@/, 'lint'],
  [/^anchore\/scan-action@/, 'audit'],
  [/^actions-rs\/audit-check@/, 'audit'],
  [/^raven-actions\/actionlint@/, 'lint'],
  [/^zizmorcore\/zizmor-action@/, 'audit'],
  [/^creyD\/prettier_action@/, null],
  [/^bufbuild\/buf-lint-action@/, 'lint'],
  [/^golang\/govulncheck-action@/, 'audit'],
];
