// --prove: show a finding instead of claiming it.
//
// Nothing from the repository is ever executed. We take the parsed script and
// write a new one that keeps only the control flow (&&, ||, |, ;, &, if, for,
// set -e, exit). Every command is replaced by one of three shell functions:
//   check_fails  returns 1 and leaves a mark (this is the check in question)
//   ok           returns 0 (every other command)
//   maybe N      a test we cannot know; all answers are tried
// Then the real shell runs that skeleton with the same flags CI would use, in
// an empty temporary folder with an empty PATH.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { TESTISH, commandName, contains, isEndless } from './shell/interp.js';
import { commands } from './shell/parse.js';

const MAX_BITS = 6;

/** Rewrites a script so that only its control flow is left. */
export function skeleton(ast, target) {
  let sites = 0;
  let loops = 0;
  const funcs = new Set();
  for (const f of walkFuncs(ast)) funcs.add(f.name);
  const fn = (name) => `f_${name.replace(/\W/g, '_')}`;
  const pad = (s) => s.split('\n').map((l) => `  ${l}`).join('\n');
  const seq = (list) => {
    if (!list.items.length) return 'ok';
    return list.items.map((x) => (x.op === '&' ? `${contains(x.node, target) ? emit(x.node) : 'ok'} &` : emit(x.node))).join('\n');
  };
  const wrap = (node) => (node.t === 'and' || node.t === 'or' ? `{\n${pad(emit(node))}\n}` : emit(node));

  function emit(n) {
    switch (n.t) {
      case 'list': return seq(n);
      case 'and': return `${emit(n.l)} && ${wrap(n.r)}`;
      case 'or': return `${emit(n.l)} || ${wrap(n.r)}`;
      case 'pipe': return n.cmds.map(emit).join(' | ');
      case 'not': return `! ${emit(n.body)}`;
      case 'sub': return `(\n${pad(seq(n.body))}\n)`;
      case 'group': return `{\n${pad(seq(n.body))}\n}`;
      case 'func': funcs.add(n.name); return `${fn(n.name)}() {\n${pad(emit(n.body))}\n}`;
      case 'if': {
        let out = '';
        n.clauses.forEach((c, i) => {
          out += `${i ? 'elif' : 'if'}\n${pad(seq(c.cond))}\nthen\n${pad(seq(c.body))}\n`;
        });
        if (n.otherwise) out += `else\n${pad(seq(n.otherwise))}\n`;
        return `${out}fi`;
      }
      case 'while':
        // With stubs `while curl ...; do sleep 1; done` would never end: one round is enough.
        if (!contains(n, target) && !isEndless(n)) return `${n.until ? 'until' : 'while'}\n${pad(seq(n.cond))}\n  ${n.until ? '! ' : ''}once ${loops++}\ndo\n${pad(seq(n.body))}\ndone`;
        return `${n.until ? 'until' : 'while'}\n${pad(seq(n.cond))}\ndo\n${pad(seq(n.body))}\ndone`;
      case 'for': {
        const count = Math.min(Math.max(n.words.length, 1), 3);
        const items = n.words.some((w) => w.dyn) || !n.words.length ? '1 2' : '1 2 3'.slice(0, count * 2 - 1);
        return `for i in ${items}; do\n${pad(seq(n.body))}\ndone`;
      }
      case 'case': {
        if (!n.items.length) return 'ok';
        let out = '';
        n.items.forEach((x, i) => { out += `${i ? 'elif' : 'if'} maybe ${sites++}; then\n${pad(seq(x.body))}\n`; });
        return `${out}fi`;
      }
      case 'test': return `maybe ${sites++}`;
      default: return simple(n);
    }
  }

  function simple(n) {
    if (n === target) return n.words[0]?.text === 'exec' ? '{ check_fails; exit $?; }' : 'check_fails';
    const name = commandName(n);
    const arg = n.words[1]?.text;
    if (!n.words.length) return 'ok';
    if (funcs.has(name)) return fn(name);
    if (name === 'true' || name === ':') return 'true';
    if (name === 'false') return 'false';
    if (name === 'break' || name === 'continue') return name;
    if (name === 'exit' || name === 'return') {
      if (arg === undefined) return name;
      if (/^\d+$/.test(arg)) return `${name} ${arg}`;
      return `{ maybe ${sites++}; ${name} $?; }`;
    }
    if (name === 'set') {
      const out = [];
      for (let i = 1; i < n.words.length; i++) {
        const m = /^([-+])([A-Za-z]+)$/.exec(n.words[i].text);
        if (!m) break;
        if (m[2].includes('e')) out.push(`set ${m[1]}e`);
        if (m[2].includes('o')) {
          const opt = n.words[++i]?.text;
          if (opt === 'errexit' || opt === 'pipefail') out.push(`set ${m[1]}o ${opt}`);
        }
      }
      return out.length ? out.join('\n') : 'ok';
    }
    if (name === 'exec' && n.words.length > 1) return '{ ok; exit $?; }';
    if (name === 'wait' && arg === undefined) return 'wait';
    if (TESTISH.has(name)) return `maybe ${sites++}`;
    return 'ok';
  }

  const body = seq(ast);
  return { body, sites };
}

function* walkFuncs(ast) {
  for (const c of commands(ast)) for (let n = c.parent; n; n = n.parent) if (n.t === 'func') yield n;
}

const PRELUDE = `ulimit -t 5 2>/dev/null || :
ok() { return 0; }
check_fails() { printf 'CHECK-RAN\\n' >&2; return 1; }
maybe() {
  eval "seen=\\$((\\\${seen_$1:-0} + 1)); seen_$1=\\$seen; bit=\\\${b$1:-0}"
  if [ "$seen" -gt 2 ]; then bit=$((1 - bit)); fi
  return "$bit"
}
once() {
  eval "round=\\$((\\\${round_$1:-0} + 1)); round_$1=\\$round"
  [ "$round" -lt 2 ]
}
`;

let shells;
/** Finds real shells once. On Windows, Git for Windows brings them. */
export function findShells() {
  if (shells) return shells;
  shells = {};
  const win = process.platform === 'win32';
  const dirs = (process.env.PATH || '').split(path.delimiter).filter((d) => path.isAbsolute(d));
  const extra = win
    ? [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs')]
        .filter(Boolean).flatMap((d) => [path.join(d, 'Git', 'bin'), path.join(d, 'Git', 'usr', 'bin')])
    : ['/bin', '/usr/bin', '/usr/local/bin'];
  if (win) for (const d of dirs) if (/git[\\/]cmd$/i.test(d)) extra.push(path.join(d, '..', 'bin'), path.join(d, '..', 'usr', 'bin'));
  for (const name of ['bash', 'sh']) {
    for (const d of [...extra, ...dirs]) {
      // System32\bash.exe is the WSL launcher, not a shell.
      if (win && /system32|windowsapps/i.test(d)) continue;
      const f = path.join(d, win ? `${name}.exe` : name);
      if (existsSync(f)) { shells[name] = f; break; }
    }
  }
  return shells;
}

/**
 * Runs the skeleton with every combination of unknown answers.
 * @param {object} ast
 * @param {object} target
 * @param {{shell?: string, errexit?: boolean, pipefail?: boolean}} frame
 */
export function simulate(ast, target, frame) {
  const sk = skeleton(ast, target);
  const found = findShells();
  const name = frame.shell === 'bash' ? 'bash' : 'sh';
  const exe = found[name] ?? found.bash;
  if (!exe) return { status: 'not-simulated', reason: 'no bash or sh was found on this computer' };
  if (sk.sites > MAX_BITS) return { status: 'not-simulated', reason: 'the script has too many conditions to try them all' };
  const args = [];
  if (frame.errexit) args.push('-e');
  if (frame.pipefail) args.push('-o', 'pipefail');
  const dir = mkdtempSync(path.join(tmpdir(), 'cantfail-'));
  const runs = [];
  const started = Date.now();
  try {
    const file = path.join(dir, 'skeleton.sh');
    writeFileSync(file, `${PRELUDE}${sk.body}\n`);
    for (let bits = 0; bits < 2 ** sk.sites; bits++) {
      const env = { PATH: path.join(dir, 'empty') };
      if (process.platform === 'win32' && process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
      for (let i = 0; i < sk.sites; i++) env[`b${i}`] = String((bits >> i) & 1);
      const r = spawnSync(exe, [...args, file], { cwd: dir, env, encoding: 'utf8', timeout: 5000, killSignal: 'SIGKILL', windowsHide: true, input: '' });
      if (r.error || r.status === null) {
        if (r.error?.code === 'ETIMEDOUT' || r.signal) {
          if (Date.now() - started > 12000) return { status: 'not-simulated', reason: 'the script did not end in the simulation' };
          continue;
        }
        return { status: 'not-simulated', reason: `the shell did not start (${r.error?.code ?? 'unknown'})` };
      }
      if (/syntax error|bad substitution|not found|Illegal option|invalid option/i.test(r.stderr)) {
        return { status: 'not-simulated', reason: 'the shell on this computer could not run the skeleton' };
      }
      runs.push({ ran: r.stderr.includes('CHECK-RAN'), code: r.status });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const hits = runs.filter((r) => r.ran);
  if (!hits.length) return { status: 'not-simulated', reason: 'the check was not reached in the simulation' };
  const red = hits.filter((r) => r.code !== 0);
  return {
    status: red.length ? 'refuted' : 'proved',
    shell: [path.basename(exe).replace(/\.exe$/i, ''), ...args].join(' '),
    paths: hits.length,
    exitCodes: [...new Set(hits.map((r) => r.code))],
    skeleton: sk.body,
  };
}
