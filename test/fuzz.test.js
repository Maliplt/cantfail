// Compares the interpreter with real shells on random scripts.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { findShells, simulate } from '../src/prove.js';
import { commandName, judge } from '../src/shell/interp.js';
import { commands, parseShell } from '../src/shell/parse.js';

function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A random script with exactly one CHECK. */
export function randomScript(seed) {
  const r = rng(seed);
  const pick = (a) => a[Math.floor(r() * a.length)];
  const other = () => pick(['echo x', 'build', 'true', 'false', '[ -f a ]', 'cat y', 'x=1', 'echo x', 'build']);
  const stmt = (depth, has) => {
    if (depth <= 0) return has ? 'CHECK' : other();
    const d = depth - 1;
    const a = (h) => stmt(d, h);
    const left = has && r() < 0.6;
    const L = has && left;
    const R = has && !left;
    switch (Math.floor(r() * 13)) {
      case 0: return `${a(L)} && ${a(R)}`;
      case 1: return `${a(L)} || ${a(R)}`;
      case 2: return `{ ${a(L)} | ${a(R)}; }`;
      case 3: return `( ${a(L)}\n${a(R)} )`;
      case 4: return `{ ${a(L)}; ${a(R)}; }`;
      case 5: return `if ${a(L)}; then ${a(R)}; else ${a(false)}; fi`;
      case 6: return `if ${a(false)}; then ${a(has)}; fi`;
      case 7: return `for i in 1 2; do ${a(L)}; ${a(R)}; done`;
      case 8: return `{ ! { ${a(has)}; }; }`;
      case 9: return `{ f${depth}() { ${a(has)}; }\nf${depth}; }`;
      case 10: return `for i in 1 2 3; do { ${a(has)}; } && break || ${a(false)}; done`;
      default: return has ? 'CHECK' : other();
    }
  };
  const lines = [];
  const n = 1 + Math.floor(r() * 3);
  const at = Math.floor(r() * n);
  for (let i = 0; i < n; i++) {
    if (r() < 0.12) lines.push(pick(['set +e', 'set -e', 'set -eo pipefail']));
    lines.push(stmt(1 + Math.floor(r() * 3), i === at));
  }
  if (r() < 0.15) lines.push(pick(['exit 0', 'exit', 'exit 1']));
  return lines.join('\n');
}

const N = Number(process.env.FUZZ || (process.platform === 'win32' ? 25 : 250));

const { bash } = findShells();
// macOS still ships bash 3.2, where a failing ( ) does not trigger set -e. CI runners use bash 5.
const old = bash && /version [1-3]\./.test(spawnSync(bash, ['--version'], { encoding: 'utf8' }).stdout ?? '');

test(`static verdicts agree with real shells on ${N} random scripts`, { skip: (!bash && 'no bash here') || (old && 'this bash is older than 4') }, (t) => {
  const seen = { can: 0, never: 0, maybe: 0 };
  const start = Number(process.env.FUZZ_SEED || 1);
  for (let seed = start; seed < start + N; seed++) {
    const src = randomScript(seed);
    const ast = parseShell(src);
    const target = [...commands(ast)].find((c) => commandName(c) === 'CHECK');
    const frame = { shell: seed % 4 === 0 && !src.includes('pipefail') ? 'sh' : 'bash', errexit: seed % 3 !== 0, pipefail: seed % 5 === 0 && seed % 4 !== 0 };
    const mine = judge(ast, target, frame);
    const real = simulate(ast, target, frame);
    if (real.status === 'not-simulated' || mine.verdict === 'unreached') continue;
    // A script that goes red when CHECK succeeds uses it the other way round.
    if (mine.verdict === 'can' && real.status === 'proved' && judge(ast, target, { ...frame, targetSucceeds: true }).verdict !== 'never') continue;
    seen[mine.verdict]++;
    const where = `seed ${seed}, flags ${JSON.stringify(frame)}\n${src}\n--- skeleton\n${real.skeleton}`;
    if (mine.verdict === 'never') assert.equal(real.status, 'proved', `said "never" but the shell exits ${real.exitCodes}\n${where}`);
    if (mine.verdict === 'can') assert.equal(real.status, 'refuted', `said "can" but the shell always exits 0\n${where}`);
  }
  t.diagnostic(JSON.stringify(seen));
  if (N >= 100) assert.ok(seen.can > 10 && seen.never > 10, JSON.stringify(seen));
});
