// Follows one script to every check it can reach, and asks of each:
// if this fails, does the failure come out at the end?
//
// workflow step -> npm script -> shell script / make target -> check

import { CHECK_ACTIONS, asCall, classify, isKnownTool, nameCategory, unwrap } from './commands.js';
import { anyMatch } from './glob.js';
import { parseMakefile } from './make.js';
import { joinRel } from './repo.js';
import { commandName, judge } from './shell/interp.js';
import { commands, parseShell } from './shell/parse.js';

export { CHECK_ACTIONS };

/**
 * @typedef {object} Leaf one check, as reached from one place
 * @property {string} command
 * @property {string} category
 * @property {string} file
 * @property {number} line
 * @property {'can'|'maybe'|'never'} verdict
 * @property {boolean} [fixer]
 * @property {object} [finding]
 * @property {string[]} via
 * @property {Set<string>} [outputs] files the output is saved to
 */

const NPM_FRAME = { shell: 'sh', errexit: false, pipefail: false, origin: 'npm' };
const MAX_DEPTH = 12;

const short = (s, n = 100) => {
  const one = s.replace(/\s*\\?\n\s*/g, ' ').replace(/\s+/g, ' ').trim();
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
};

/**
 * @param {import('./repo.js').Repo} repo
 * @param {object} o
 * @param {string} o.text
 * @param {string} o.file
 * @param {(line: number) => number} o.lineOf
 * @param {object} o.frame   how the shell is started
 * @param {string|null} o.cwd repo-relative folder, null when unknown
 * @param {string[]} [o.stack]
 * @param {string[]} [o.via]
 * @returns {Leaf[]}
 */
export function analyzeScript(repo, o) {
  const { file, lineOf, frame } = o;
  const stack = o.stack ?? [];
  const via = o.via ?? [];
  if (stack.length > MAX_DEPTH) return [];
  let ast;
  try {
    ast = parseShell(o.text);
  } catch {
    return [];
  }
  const leaves = [];
  const cwds = trackCwd(ast, o.cwd);

  for (const cmd of commands(ast)) {
    if (!cmd.words.length) continue;
    const texts = cmd.words.map((w) => w.text);
    texts[0] = texts[0].replace(/^\$\{?(PYTHON3?|PY|MAKE|NPM|NPX|CARGO|GO)\}?$/, (_, v) => v.toLowerCase().replace(/^py$/, 'python'));
    if (/^\$/.test(texts[0])) continue;
    const words = unwrap(texts);
    if (!words.length) continue;
    const cwd = cwds.get(cmd);
    const line = lineOf(cmd.line);
    const at = { file, line, via, command: short(texts.join(' ')), full: ast.src.slice(cmd.start, cmd.end) };
    const ctx = { repo, stack, via, cwd, at, words, file, lineOf, cmd, frame };

    let found = guardLeaf(cmd, words, at) ?? null;
    if (!found) {
      const call = asCall(words);
      found = call ? expand(ctx, call) : null;
      if (!found && !call) {
        const c = classify(words);
        if (c) found = [{ ...at, category: c.category, fixer: c.fixer, verdict: 'can', ...toolRules(ctx, words) }];
        else {
          const extra = reportOnly(ctx, words) ?? findExec(ctx, words);
          if (extra) found = [{ ...at, verdict: 'never', ...extra }];
        }
      }
    }
    if (!found?.length) continue;

    const v = judge(ast, cmd, frame);
    if (v.verdict === 'unreached') continue;
    // `if git diff --quiet; then ...` asks a question, it is not a check.
    if (v.verdict !== 'can' && words[0] === 'git' && ['no-errexit', 'background', 'condition-ignored', 'or-true', 'and-list-ignored', 'negated', 'retry-loop', undefined].includes(v.rule)) continue;
    for (const leaf of found) {
      const next = { ...leaf, outputs: new Set([...(leaf.outputs ?? []), ...v.files]) };
      if (leaf.verdict !== 'never') {
        if (v.verdict === 'never') {
          next.verdict = 'never';
          next.finding = {
            rule: v.rule,
            file,
            line: lineOf(v.detail.node.line ?? cmd.line),
            source: short(excerpt(ast, v.detail.node, cmd)),
            full: excerpt(ast, v.detail.node, cmd),
            detail: describe(v, ast, cmd, frame),
            looked: v.looked,
            guarded: v.guarded && frame.origin === 'script',
            text: ast.src,
            proof: { ast, target: cmd, frame },
          };
        } else if (v.verdict === 'maybe') next.verdict = 'maybe';
      }
      leaves.push(next);
    }
  }
  return leaves;
}

/** The source text of the construct that swallows the failure. */
function excerpt(ast, node, cmd) {
  const [a, b] = span(node);
  if (a === undefined || b === undefined) return ast.src.slice(cmd.start, cmd.end);
  return (node.t === 'not' ? '! ' : '') + ast.src.slice(a, b);
}

function span(node) {
  if (node.start !== undefined) return [node.start, node.end];
  switch (node.t) {
    case 'and': case 'or': return [span(node.l)[0], span(node.r)[1]];
    case 'pipe': return [span(node.cmds[0])[0], span(node.cmds.at(-1))[1]];
    case 'not': return span(node.body);
    default: return [undefined, undefined];
  }
}

function describe(v, ast, cmd, frame) {
  const d = { frame };
  if (v.rule === 'pipe-swallow') d.sink = v.detail.sink;
  if (v.rule === 'or-true') {
    const [a, b] = span(v.detail.rhs);
    d.rhs = short(ast.src.slice(a, b), 40);
  }
  if (v.rule === 'no-errexit' || v.rule === 'background') {
    const all = [...commands(ast)];
    const after = all.slice(all.indexOf(cmd) + 1);
    d.last = after.length ? short(ast.src.slice(after.at(-1).start, after.at(-1).end), 50) : '';
    d.ignored = v.detail.ignored;
    if (v.detail.last) d.last = short(excerpt(ast, v.detail.last, cmd), 50);
    d.setE = all.some((c) => commandName(c) === 'set' && /\+\w*e|\+o errexit/.test(ast.src.slice(c.start, c.end)));
  }
  return d;
}

/** Folder in effect at each command. Subshells and pipes keep their own. */
function trackCwd(ast, start) {
  const map = new Map();
  const go = (n, cwd) => {
    switch (n.t) {
      case 'cmd': {
        map.set(n, cwd);
        const name = commandName(n);
        if ((name === 'cd' || name === 'pushd') && n.words.length === 2) return joinRel(cwd, n.words[1].text);
        if (name === 'cd' || name === 'popd' || name === 'pushd') return null;
        return cwd;
      }
      case 'list': for (const i of n.items) cwd = go(i.node, cwd); return cwd;
      case 'and': case 'or': return go(n.r, go(n.l, cwd));
      case 'pipe': for (const c of n.cmds) go(c, cwd); return cwd;
      case 'sub': go(n.body, cwd); return cwd;
      case 'not': case 'group': case 'func': return go(n.body, cwd);
      case 'if': {
        for (const c of n.clauses) { cwd = go(c.cond, cwd); go(c.body, cwd); }
        if (n.otherwise) go(n.otherwise, cwd);
        return cwd;
      }
      case 'while': go(n.cond, cwd); go(n.body, cwd); return cwd;
      case 'for': go(n.body, cwd); return cwd;
      case 'case': for (const i of n.items) go(i.body, cwd); return cwd;
      default: return cwd;
    }
  };
  go(ast, start);
  return map;
}

/** `! grep forbidden src` as a statement of its own is a check. */
function guardLeaf(cmd, words, at) {
  const not = cmd.parent?.t === 'pipe' ? cmd.parent.parent : cmd.parent;
  if (not?.t !== 'not' || not.parent?.t !== 'list') return null;
  const p = not.parent.parent;
  if (p && (p.t === 'if' && p.clauses.some((c) => c.cond === not.parent))) return null;
  if (p && p.t === 'while' && p.cond === not.parent) return null;
  const isGrep = ['grep', 'egrep', 'rg', 'ack', 'ag'].includes(words[0]) || (words[0] === 'git' && words[1] === 'grep');
  if (!isGrep) return null;
  if (cmd.parent.t === 'pipe' && cmd.parent.cmds.at(-1) !== cmd) return null;
  return [{ ...at, command: `! ${at.command}`, category: 'lint', verdict: 'can' }];
}

// --- calls into the rest of the repo --------------------------------------

function expand(ctx, call) {
  if (call.kind === 'inline') return inline(ctx, call);
  if (call.kind === 'script') return script(ctx, call);
  if (call.kind === 'make') return make(ctx, call);
  return npm(ctx, call);
}

function inline(ctx, call) {
  return analyzeScript(ctx.repo, {
    text: call.code,
    file: ctx.file,
    lineOf: (l) => ctx.lineOf(ctx.cmd.line + l - 1),
    frame: { ...call.frame, origin: 'inline' },
    cwd: ctx.cwd,
    stack: [...ctx.stack, 'inline'],
    via: ctx.via,
  });
}

const opaque = (ctx, name, isFile = false) => {
  const category = nameCategory(name);
  return category && !(isFile && ['audit', 'build', 'check'].includes(category)) ? [{ ...ctx.at, category, verdict: 'can', opaque: true }] : [];
};

function shebang(text) {
  const m = /^#!\s*(\S+)(.*)/.exec(text ?? '');
  if (!m) return null;
  let shell = m[1].replace(/^.*\//, '');
  let args = m[2].trim();
  if (shell === 'env') {
    args = args.replace(/^-S\s*/, '');
    const [s, ...r] = args.split(/\s+/);
    shell = s ?? '';
    args = r.join(' ');
  }
  return { shell, errexit: /(^|\s)-[a-z]*e|errexit/.test(args), pipefail: /pipefail/.test(args) };
}

function script(ctx, call) {
  const rel = joinRel(ctx.cwd, call.path);
  const base = call.path.replace(/^.*[\\/]/, '').replace(/\.\w+$/, '');
  const text = rel === null || !ctx.repo.isFile(rel) ? null : ctx.repo.read(rel);
  const bang = shebang(text);
  const isShell = text !== null && (bang ? /^(ba|da|z|k|a)?sh$/.test(bang.shell) : /\.(sh|bash)$/.test(rel) || !call.direct);
  if (!isShell) {
    if (!call.direct && text === null) return opaque(ctx, base, true);
    const c = classify([base, ...ctx.words.slice(1)]);
    if (c) return [{ ...ctx.at, category: c.category, fixer: c.fixer, verdict: 'can' }];
    return opaque(ctx, base, true);
  }
  if (ctx.stack.includes(rel)) return [];
  const frame = call.direct
    ? { shell: bang && /bash|zsh/.test(bang.shell) ? 'bash' : 'sh', errexit: !!bang?.errexit, pipefail: !!bang?.pipefail }
    : { ...call.frame, bypassed: !!bang?.errexit && !call.frame.errexit };
  // Big test scripts are often called from many steps: work them out once.
  const key = JSON.stringify([rel, ctx.cwd, frame]);
  let known = ctx.repo.scripts.get(key);
  if (!known) {
    known = analyzeScript(ctx.repo, {
      text, file: rel, lineOf: (l) => l, frame: { ...frame, origin: 'script' },
      cwd: ctx.cwd, stack: [...ctx.stack, rel], via: [],
    });
    ctx.repo.scripts.set(key, known);
  }
  const leaves = known.map((l) => ({ ...l, via: [...ctx.via, rel, ...l.via] }));
  return leaves.length ? leaves : opaque(ctx, base, true);
}

function make(ctx, call) {
  const dir = call.scope === 'dir' ? joinRel(ctx.cwd, call.where) : ctx.cwd;
  const label = call.names[0];
  const fallback = () => (label ? opaque(ctx, label) : [{ ...ctx.at, category: 'build', verdict: 'can', opaque: true }]);
  if (dir === null) return fallback();
  const names = call.file ? [call.file] : ['GNUmakefile', 'makefile', 'Makefile'];
  const rel = names.map((n) => joinRel(dir, n)).find((f) => f !== null && ctx.repo.isFile(f));
  if (!rel) return fallback();
  let mk = ctx.repo.makefiles.get(rel);
  if (!mk) {
    mk = parseMakefile(ctx.repo.read(rel) ?? '');
    ctx.repo.makefiles.set(rel, mk);
  }
  const out = [];
  const seen = new Set();
  const visit = (name) => {
    const id = `${rel}:${name}`;
    if (seen.has(id) || ctx.stack.includes(id)) return;
    seen.add(id);
    const t = mk.targets.get(name);
    if (!t) return;
    for (const d of mk.deps(t)) visit(d);
    for (const r of mk.recipes(t)) {
      const leaves = analyzeScript(ctx.repo, {
        text: r.text, file: rel, lineOf: (l) => r.line + l - 1, frame: { ...mk.frame, origin: 'make' },
        cwd: dir, stack: [...ctx.stack, id], via: [...ctx.via, `make ${name}`],
      });
      for (const l of leaves) {
        if ((r.ignore || call.ignoreErrors) && l.verdict !== 'never') {
          out.push({ ...l, verdict: 'never', finding: { rule: 'make-ignore', file: rel, line: r.line, source: `-${short(r.text)}`, detail: { flag: !r.ignore } } });
        } else out.push(l);
      }
    }
  };
  for (const n of call.names.length ? call.names : [mk.first]) if (n) visit(n);
  return out.length ? out : fallback();
}

function npm(ctx, call) {
  const { repo } = ctx;
  let pkgs = [];
  let known = true;
  if (call.scope === 'all') pkgs = repo.workspaces;
  else if (call.scope === 'root') pkgs = [repo.pkg('')];
  else if (call.scope === 'dir') pkgs = [repo.nearestPkg(joinRel(ctx.cwd, call.where))];
  else if (call.scope === 'pkg') {
    const want = (call.where ?? '').replace(/^\.\//, '').replace(/\/$/, '');
    pkgs = repo.workspaces.filter((p) => p.name === want || p.dir === want || p.dir.endsWith(`/${want}`));
  } else {
    pkgs = [repo.nearestPkg(ctx.cwd)];
    known = ctx.cwd !== null && repo.isDir(ctx.cwd || '.');
  }
  pkgs = pkgs.filter(Boolean);
  const many = call.scope === 'all';
  // With a filter we do not know which packages run.
  if (call.filtered) return call.names.flatMap((n) => opaque(ctx, n));
  const out = [];

  for (const wanted of call.names) {
    if (/[$]/.test(wanted)) continue;
    const pick = (p) => (call.glob && wanted.includes('*')
      ? [...p.scripts.keys()].filter((k) => anyMatch(wanted.replace(/:/g, '/'), [k.replace(/:/g, '/')]))
      : p.scripts.has(wanted) ? [wanted] : []);
    const hits = pkgs.flatMap((p) => pick(p).map((n) => ({ p, n })));
    if (!hits.length) {
      if (call.bin) {
        const inner = unwrap(call.bin);
        const next = asCall(inner);
        if (next && next.kind !== 'script') { out.push(...expand({ ...ctx, words: inner }, next)); continue; }
        const c = classify(call.bin);
        if (c) { out.push({ ...ctx.at, category: c.category, fixer: c.fixer, verdict: 'can', ...toolRules(ctx, call.bin) }); continue; }
        if (isKnownTool(call.bin[0])) continue; // `yarn cypress install`
      }
      const category = nameCategory(wanted);
      if (!category) continue;
      const sure = known && pkgs.length > 0 && !(call.scope === 'pkg');
      if (call.ifPresent && sure) {
        out.push({ ...ctx.at, category, verdict: 'never', finding: {
          rule: 'if-present-missing', file: ctx.at.file, line: ctx.at.line, source: ctx.at.command,
          detail: { script: wanted, where: many ? 'any workspace package' : pkgs[0].file, many },
        } });
      } else out.push({ ...ctx.at, category, verdict: 'can', opaque: true });
      continue;
    }
    let group = [];
    const noops = [];
    for (const { p, n } of hits) {
      const id = `${p.file}#${n}`;
      if (ctx.stack.includes(id)) continue;
      let any = false;
      for (const name of [`pre${n}`, n, `post${n}`]) {
        const s = p.scripts.get(name);
        if (!s) continue;
        const leaves = analyzeScript(repo, {
          text: s.text, file: p.file, lineOf: () => s.line, frame: NPM_FRAME,
          cwd: p.dir, stack: [...ctx.stack, id], via: [...ctx.via, `npm run ${name}`],
        }).map((l) => (l.finding ? { ...l, script: l.script ?? name } : { ...l, script: l.script ?? name }));
        if (leaves.length) any = true;
        group.push(...leaves);
      }
      if (any) continue;
      const s = p.scripts.get(n);
      const category = nameCategory(n);
      if (!category) continue;
      if (isNoop(s.text) && category === 'build') continue; // packages without a build step are normal
      if (isNoop(s.text)) noops.push({ p, s, category });
      else group.push({ ...ctx.at, category, verdict: 'can', opaque: true, script: n });
    }
    // In a monorepo one package without tests is normal; all of them is not.
    if (noops.length && !group.length) {
      const { p, s, category } = noops[0];
      group.push({ ...ctx.at, category, verdict: 'never', script: s.name, finding: {
        rule: 'noop-script', file: p.file, line: s.line, source: `"${s.name}": ${JSON.stringify(s.text)}`,
        detail: { script: s.name, many: noops.length > 1 ? noops.length : 0 },
      } });
    }
    if (many && group.some((l) => l.verdict === 'can')) group = group.filter((l) => !['no-tests', 'empty-glob'].includes(l.finding?.rule));
    out.push(...group);
  }
  return out;
}

/** Does a script do nothing but talk and exit 0? */
export function isNoop(text) {
  if (!text.trim()) return true;
  let ast;
  try { ast = parseShell(text); } catch { return false; }
  const all = [...commands(ast)];
  return all.length > 0 && all.every((c) => {
    const n = commandName(c);
    if (/\$\(|`/.test(c.words.map((w) => w.raw).join(' '))) return false;
    if (n === 'exit') return !c.words[1] || c.words[1].text === '0';
    return ['echo', 'printf', 'true', ':'].includes(n);
  });
}

// --- rules about the tools themselves --------------------------------------

const own = (ctx, rule, detail = {}) => ({
  verdict: 'never',
  finding: { rule, file: ctx.at.file, line: ctx.at.line, source: ctx.at.command, detail },
});

const TEST_FILE = /(?:^|[/._-])(?:test|tests|spec|specs|e2e|cy|it)\.[cm]?[jt]sx?$|(?:^|\/)__tests__\/.+\.[cm]?[jt]sx?$|(?:^|\/)(?:test|tests|spec|e2e)\/.+\.[cm]?[jt]sx?$/i;
const NODE_TEST_FILE = /(?:^|\/)(?:[^/]*[._-]test|test-[^/]*|test)\.[cm]?[jt]s$|(?:^|\/)test\/.+\.[cm]?[jt]s$/;

/** Checks whose own flags or inputs keep them green. */
function toolRules(ctx, words) {
  const name = words[0].replace(/^.*[\\/]/, '');
  const args = words.slice(1);
  const line = args.join(' ');
  if (/(^|\s)--exit-zero(\s|$|=true)/.test(line)) return own(ctx, 'exit-zero', { flag: '--exit-zero' });
  const m = /--issues-exit-code[= ]0(\s|$)/.exec(line);
  if (m) return own(ctx, 'exit-zero', { flag: '--issues-exit-code=0' });
  if (name === 'cppcheck' && !/--error-exitcode/.test(line)) return own(ctx, 'report-only', { tool: 'cppcheck', flag: '--error-exitcode=1' });
  if (name === 'semgrep' && !/^(ci|test)\b|--(validate|test)\b/.test(line) && !/--error\b/.test(line)) return own(ctx, 'report-only', { tool: 'semgrep scan', flag: '--error' });

  if (ctx.cwd === null) return {};
  if (['node', 'tsx', 'ts-node'].includes(name) && !/(^|\s)--(test|check)(\s|$)/.test(line)) {
    const file = joinRel(ctx.cwd, args.find((x) => !x.startsWith('-')));
    if (file && classify(words)?.category === 'test' && saysNothing(ctx.repo, file)) return own(ctx, 'no-assertions', { path: file });
  }
  const prefix = ctx.cwd ? `${ctx.cwd}/` : '';
  if (/(^|\s)--(passWithNoTests|pass-with-no-tests|pass-on-no-tests)(\s|$|=true)/.test(line)) {
    if (!/(^|\s)(--root|--dir|--rootDir|--config|-c|--projects?|--workspace)\b/.test(line)) {
      const some = ctx.repo.files.some((f) => f.startsWith(prefix) && TEST_FILE.test(f));
      if (!some) return own(ctx, 'no-tests', { flag: /--pass\S+/.exec(line)[0], where: ctx.cwd || 'this repository' });
    }
  }
  if (name === 'node' && /(^|\s)--test(\s|$)/.test(line)) {
    const files = [];
    for (let i = 0; i < args.length; i++) {
      if (/^(-r|--require|--import|--loader|--experimental-loader|--test-reporter|--test-reporter-destination|--test-name-pattern|--env-file|--test-concurrency|--test-timeout|-C|--conditions)$/.test(args[i])) i++;
      else if (!args[i].startsWith('-')) files.push(args[i]);
    }
    if (files.length && files.every((f) => /[*?[{]/.test(f) && !/\$/.test(f))) {
      const missing = files.every((g) => {
        const full = prefix + g.replace(/^\.\//, '');
        const base = full.slice(0, full.search(/[*?[{]/)).replace(/[^/]*$/, '');
        // Compiled output is not in git; we cannot say anything about it.
        if (base && !ctx.repo.files.some((f) => f.startsWith(base))) return false;
        if (/(^|\/)(dist|build|out|lib|\.?tmp|esm|cjs|output)\//.test(base)) return false;
        return !anyMatch(full, ctx.repo.files) && !anyMatch(full.replace(/js$/, 'ts'), ctx.repo.files);
      });
      if (missing) return own(ctx, 'empty-glob', { glob: files.join(' ') });
    }
    if (!files.length && ctx.repo.files.length < 200000 && !ctx.repo.files.some((f) => f.startsWith(prefix) && NODE_TEST_FILE.test(f))) {
      return own(ctx, 'empty-glob', { glob: 'node --test (default file names)' });
    }
  }
  return {};
}

/** A test file, run directly, without anything that could turn it red on purpose. */
function saysNothing(repo, file) {
  const f = [file, `${file}.js`, `${file}/index.js`].find((x) => repo.isFile(x));
  if (!f || !/\.[cm]?[jt]s$/.test(f)) return false;
  const code = (repo.read(f) ?? '').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '');
  if (/assert|expect|should|throw|process\.(exit|exitCode|abort)|\btest\s*\(|\bit\s*\(|describe|reject|\bt\.|\btape\b|spawn|exec|fork\(|jest|mocha|jasmine|karma|runner|\brun\w*\(|\.each|compare|verify|check|fail/i.test(code)) return false;
  // A local helper may do the asserting.
  const local = [...code.matchAll(/(?:from\s*|require\s*\(\s*|import\s*\(?\s*)['"](\.[^'"]*)['"]/g)].map((m) => m[1]);
  return local.length < 2 && !local.some((x) => /^\.\/|test|spec|util|helper|case/i.test(x));
}

/** Commands that only print what is wrong. */
function reportOnly(ctx, words) {
  const name = words[0].replace(/^.*[\\/]/, '');
  const alone = !['pipe'].includes(ctx.cmd.parent?.t) && !ctx.cmd.redirs.some((r) => />/.test(r.op) && !/null/.test(r.target.text));
  if (!alone) return null;
  const line = words.slice(1).join(' ');
  if (name === 'gofmt' && /(^|\s)-[sd]*l/.test(line) && !/(^|\s)-\w*w/.test(line)) {
    return { category: 'lint', ...own(ctx, 'report-only', { tool: 'gofmt -l', flag: null }) };
  }
  if ((name === 'black' || name === 'isort') && /(^|\s)--diff\b/.test(line) && !/--check/.test(line)) {
    return { category: 'lint', ...own(ctx, 'report-only', { tool: `${name} --diff`, flag: '--check' }) };
  }
  return null;
}

/** `find -exec cmd \;` exits 0 whatever cmd does. */
function findExec(ctx, words) {
  if (words[0] !== 'find') return null;
  const i = words.findIndex((w) => w === '-exec' || w === '-execdir');
  if (i < 0) return null;
  const end = words.findIndex((w, k) => k > i && (w === ';' || w === '+'));
  if (end < 0 || words[end] !== ';') return null;
  const inner = unwrap(words.slice(i + 1, end));
  const text = inner.join(' ');
  const c = classify(inner) ?? (/^(bash|sh) -n |^php -l |^node --check |^python[\d.]* -m py_compile |^py_compile |^xmllint .*--noout|^visudo -c/.test(text) ? { category: 'lint' } : null);
  if (!c || c.fixer) return null;
  return { category: c.category, ...own(ctx, 'find-exec', { inner: short(text, 60) }) };
}
