import { RULES, RULE_IDS } from '../rules.js';

const paint = (on) => {
  const c = (code) => (s) => (on ? `\u001b[${code}m${s}\u001b[0m` : String(s));
  return { bold: c('1'), dim: c('2'), red: c('31'), green: c('32'), yellow: c('33'), cyan: c('36') };
};

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function wrap(s, width, indent) {
  const out = [];
  let line = '';
  // Code in backticks stays on one line.
  for (const w of s.match(/(?:`[^`]*`|\S)+/g) ?? []) {
    if (line && line.length + 1 + w.length > width) { out.push(line); line = w; } else line = line ? `${line} ${w}` : w;
  }
  if (line) out.push(line);
  return out.join(`\n${' '.repeat(indent)}`);
}

/** Text from the repository must not steer the terminal or hide in it. */
export function printable(result) {
  const clean = (k, v) => (typeof v !== 'string' || k === 'skeleton' ? v : v.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, ' '));
  return JSON.parse(JSON.stringify(result, clean));
}

/** Checks that cannot fail, but are low confidence or silenced. */
export const quietChecks = (result) => result.checks.filter((c) => c.verdict === 'never-low' || c.verdict === 'suppressed').length;

const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

const baseName = (f) => f.replace(/^\.github\/workflows\//, '');

/** One row per job: how many checks it has, how many can fail. */
function table(result, p, width) {
  const jobs = new Map();
  for (const c of result.checks) {
    for (const place of c.places) {
      const k = `${place.file}\u0000${place.job}`;
      if (!jobs.has(k)) jobs.set(k, { file: baseName(place.file), job: place.job, total: 0, never: 0 });
      const j = jobs.get(k);
      j.total++;
      if (c.verdict === 'never') j.never++;
    }
  }
  const rows = [...jobs.values()].filter((j) => j.never);
  if (!rows.length) return '';
  const limit = Math.max(20, Math.min(46, width - 40));
  const name = (j) => clip(j.file === j.job ? j.file : `${j.file} > ${j.job}`, limit);
  const w = Math.max(3, ...rows.map((j) => name(j).length));
  const lines = [p.dim(`  ${'job'.padEnd(w)}   checks   can fail`)];
  for (const j of rows) {
    const ok = j.total - j.never;
    const dead = ok === 0;
    lines.push(`  ${name(j).padEnd(w)}   ${String(j.total).padStart(6)}   ${(dead ? p.red : p.yellow)(String(ok).padStart(8))}${dead ? p.red('   nothing here can go red') : ''}`);
  }
  return lines.join('\n');
}

export function text(raw, { color, all, prove, width }) {
  const result = printable(raw);
  const p = paint(color);
  const cols = Math.min(Math.max(width || 88, 50), 100);
  const out = [''];
  const { total, never } = result;
  const quiet = quietChecks(result);
  const shown = result.findings.filter((f) => all || f.confidence !== 'low');
  const low = result.findings.filter((f) => f.confidence === 'low');
  const traps = shown.filter((f) => f.category === 'condition');
  const main = shown.filter((f) => f.category !== 'condition');

  if (!result.files.length) {
    out.push(p.bold('Nothing to look at.'), '', 'No .github/workflows, .gitlab-ci.yml, git hooks or package.json scripts here.', '');
    return out.join('\n');
  }
  const where = result.hasCi ? 'in this repo' : 'in this repo (no CI found, looking at local scripts)';
  if (!total) out.push(p.bold(`No checks found ${where}.`), '', `Looked at ${plural(result.files.length, 'file')}, and saw no test, lint, type, build or audit command.`);
  else if (never) out.push(`${p.bold(p.red(`${never} of ${plural(total, 'check')}`))} ${p.bold(`${where} can never fail`)}`);
  else if (result.jobOnly) out.push(p.bold(`${plural(total, 'check')} ${where}`));
  else if (quiet) out.push(p.bold(`${total - quiet} of ${plural(total, 'check')} ${where} can fail`), `The rest (${quiet}) is silenced or has low confidence.`);
  else out.push(`${p.green(p.bold(total === 1 ? 'The only check' : `All ${total} checks`))} ${p.bold(`${where} can fail`)}.`);
  if (result.jobOnly) out.push(`${plural(result.jobOnly, 'check')} can fail ${result.jobOnly === 1 ? 'its' : 'their'} own job, but the run stays green`);
  out.push('');
  const t = table(result, p, cols);
  if (t) out.push(t, '');

  const show = (f) => {
    const mark = f.confidence === 'high' ? p.red('high  ') : f.confidence === 'medium' ? p.yellow('medium') : p.dim('low   ');
    out.push(`${mark} ${p.bold(`${f.file}:${f.line}`)}  ${p.dim(f.rule)}`);
    out.push(`       ${clip(f.source, cols - 7)}`);
    if (f.checkFile !== f.file || f.checkLine !== f.line) {
      const same = f.source.includes(f.command);
      out.push(p.dim(`       check: ${same && f.checkFile === f.file ? '' : `${clip(f.command, 50)} `}(${f.checkFile}:${f.checkLine})`));
    }
    if (f.places.length && (f.places[0].file !== f.file || f.places.length > 1)) {
      const list = f.places.slice(0, 3).map((x) => `${baseName(x.file)} > ${x.job}`);
      out.push(p.dim(`       runs in: ${[...new Set(list)].join(', ')}${f.places.length > 3 ? ` and ${f.places.length - 3} more` : ''}`));
    }
    out.push(`       ${wrap(f.why, cols - 7, 7)}`);
    out.push(`       ${p.green('fix:')} ${wrap(f.fix, cols - 12, 12)}`);
    for (const n of f.notes) out.push(p.dim(`       note: ${n}`));
    if (prove) out.push(proof(f.simulation, p));
    out.push('');
  };
  main.forEach(show);
  if (traps.length) {
    out.push(p.bold(`${plural(traps.length, 'condition')} that ${traps.length === 1 ? 'is' : 'are'} always true`), '');
    traps.forEach(show);
  }

  if (!all && low.length) {
    const said = low.filter((f) => f.declared).length;
    out.push(p.dim(wrap(`${low.length} more with low confidence${said ? ` (${said} marked as non-blocking on purpose)` : ''}. Use --all to list them.`, cols, 0)));
  }
  if (result.suppressed.length) out.push(p.dim(`${result.suppressed.length} silenced with cantfail-ignore.`));
  if (result.refuted) out.push(p.dim(`${result.refuted} dropped because the simulation did go red.`));
  for (const n of result.notes) out.push(p.yellow(`note: ${n}`));
  if (never && !prove && result.findings.some((f) => f.confidence !== 'low' && PROVABLE.has(f.rule))) out.push(p.dim('Not convinced? Run it again with --prove.'));
  while (out.at(-1) === '') out.pop();
  out.push('');
  return out.join('\n');
}

const PROVABLE = new Set(['or-true', 'pipe-swallow', 'no-errexit', 'forced-exit-0', 'and-list-ignored', 'condition-ignored', 'retry-loop', 'negated', 'background']);

function proof(s, p) {
  if (!s) return '';
  if (s.status === 'not-simulated') return p.dim(`       proof: not simulated (${s.reason})`);
  const n = s.paths === 1 ? 'the check failed' : `the check failed on all ${s.paths} paths tried`;
  return `       ${p.cyan('proof:')} ran the control flow with \`${s.shell}\`: ${n}, exit code ${p.bold(s.exitCodes.join(', '))}\n${p.dim(s.skeleton.split('\n').slice(0, 14).map((l) => `         | ${l}`).join('\n'))}${s.skeleton.split('\n').length > 14 ? p.dim('\n         | ...') : ''}`;
}

export function listRules(color) {
  const p = paint(color);
  const w = Math.max(...RULE_IDS.map((r) => r.length));
  return [...RULE_IDS.map((id) => `${p.bold(id.padEnd(w))}  ${RULES[id].confidence.padEnd(6)}  ${RULES[id].title}`), '', 'cantfail --explain <rule> tells you more.'].join('\n');
}

export function explainRule(id, color) {
  const p = paint(color);
  return `${p.bold(id)} (${RULES[id].confidence} confidence)\n${RULES[id].title}\n\n${wrap(RULES[id].doc, 80, 0)}`;
}
