// Public API: scan(dir) returns every check and what can stop it from failing.

import { existsSync, statSync } from 'node:fs';
import { analyzeScript, isNoop } from './analyze.js';
import { nameCategory } from './commands.js';
import { analyzeGitHub } from './github.js';
import { analyzeGitLab } from './gitlab.js';
import { analyzeHooks } from './hooks.js';
import { simulate } from './prove.js';
import { Repo } from './repo.js';
import { RULES, RULE_IDS } from './rules.js';
import { settle } from './settle.js';

export { RULES, RULE_IDS };

export class UsageError extends Error {}

/** Without any CI file, look at the check scripts people run by hand. */
function analyzeLocal(repo) {
  const pkg = repo.pkg('');
  const checks = [];
  if (!pkg) return { checks, files: [] };
  for (const s of pkg.scripts.values()) {
    const category = nameCategory(s.name);
    if (!category || category === 'build') continue;
    const where = { file: pkg.file, kind: 'script', workflow: pkg.file, job: s.name };
    let leaves = analyzeScript(repo, { text: s.text, file: pkg.file, lineOf: () => s.line, cwd: '', frame: { shell: 'sh', errexit: false, pipefail: false, origin: 'npm' }, via: [] });
    if (!leaves.length && isNoop(s.text)) {
      leaves = [{ command: `npm run ${s.name}`, category, file: pkg.file, line: s.line, via: [], verdict: 'never', finding: { rule: 'noop-script', file: pkg.file, line: s.line, source: `"${s.name}": ${JSON.stringify(s.text)}`, detail: { script: s.name, local: true } } }];
    }
    checks.push(...leaves.map((l) => ({ ...settle({ ...l, script: s.name }, { repo }), where, step: s.name })));
  }
  return { checks, files: [pkg.file] };
}

const IGNORE = /cantfail-ignore(?:\[([\w, -]+)\])?(?::\s*(.*?))?\s*(?:-->|\*\/)?$/;

/** `# cantfail-ignore: reason` on the line, above it, or "cantfail": {"ignore": {...}} in package.json. */
function suppression(repo, f) {
  if (/(^|\/)package\.json$/.test(f.file)) {
    const pkg = repo.pkg(f.file.replace(/\/?package\.json$/, ''));
    const list = pkg?.json.cantfail?.ignore;
    if (list && typeof list === 'object') {
      for (const [name, reason] of Object.entries(list)) {
        if (pkg.scripts.get(name)?.line === f.line) return String(reason) || 'no reason given';
      }
    }
    return null;
  }
  const lines = (repo.read(f.file) ?? '').split('\n');
  const look = [lines[f.line - 1]];
  for (let i = f.line - 2; i >= 0 && /^\s*#/.test(lines[i]); i--) look.push(lines[i]);
  for (const l of look) {
    const m = l && l.includes('#') ? IGNORE.exec(l.trim()) : null;
    if (!m) continue;
    if (m[1] && !m[1].split(',').map((x) => x.trim()).includes(f.rule)) continue;
    return m[2] || 'no reason given';
  }
  return null;
}

/** Rules where the same command elsewhere is no comfort. */
const ABOUT_THE_FILE = new Set(['gate-skipped', 'gate-ignores-needs', 'no-tests', 'noop-script', 'if-present-missing', 'empty-glob', 'no-assertions', 'report-only', 'job-continue-on-error', 'allow-failure']);

/** One line can switch off many checks: tell that once. */
function groupByLine(findings) {
  const out = [];
  const seen = new Map();
  for (const f of findings) {
    const id = `${f.rule}:${f.file}:${f.line}`;
    const old = seen.get(id);
    if (!old) { seen.set(id, f); out.push({ ...f, commands: [f.command], members: [f.check] }); seen.set(id, out.at(-1)); continue; }
    if (!old.commands.includes(f.command)) old.commands.push(f.command);
    old.members.push(f.check);
    if (f.confidence !== old.confidence && RANK[f.confidence] < RANK[old.confidence]) { old.confidence = f.confidence; old.notes = f.notes; old.declared = f.declared; }
  }
  return out;
}

const RUN_ONLY = new Set(['job-continue-on-error', 'allow-failure']);
const RANK = { high: 0, medium: 1, low: 2 };

const tool = (s) => norm(s).split(' ').slice(0, /^(npm|yarn|pnpm|cargo|go) /.test(norm(s)) ? 2 : 1).join(' ');
const norm = (s) => s.replace(/\s+/g, ' ').replace(/^(npx|yarn|pnpm|bunx|uv run|poetry run) /, '').trim();

/**
 * @param {string} dir
 * @param {{prove?: boolean}} [opts]
 */
export function scan(dir, opts = {}) {
  if (!existsSync(dir)) throw new UsageError(`No such folder: ${dir}`);
  if (!statSync(dir).isDirectory()) throw new UsageError(`Not a folder: ${dir}`);
  const repo = new Repo(dir);
  const gh = analyzeGitHub(repo);
  const gl = analyzeGitLab(repo);
  const hooks = analyzeHooks(repo);
  const hasCi = gh.files.length + gl.files.length > 0;
  const local = hasCi ? { checks: [], files: [] } : analyzeLocal(repo);
  const raw = [...gh.checks, ...gl.checks, ...hooks.checks, ...local.checks];

  // The same line can be reached from many jobs. One check = one place where
  // it is defined plus one place where its result is lost.
  const checks = new Map();
  for (const c of raw) {
    const f = c.finding;
    const key = [c.where.kind === 'hook' ? 'hook' : 'ci', c.file, c.line, c.command, c.verdict === 'never' ? `${f.rule}:${f.file}:${f.line}` : 'ok'].join('\u0000');
    const place = { ...c.where, step: c.step, line: c.stepLine ?? c.line };
    const old = checks.get(key);
    if (old) {
      if (!old.places.some((p) => p.file === place.file && p.job === place.job && p.step === place.step)) old.places.push(place);
      if (old.verdict === 'maybe' && c.verdict === 'can') old.verdict = 'can';
      continue;
    }
    checks.set(key, { command: c.command, category: c.category, file: c.file, line: c.line, verdict: c.verdict, via: c.via ?? [], places: [place], finding: f });
  }
  const list = [...checks.values()];

  // When the very same command can fail in another CI job, the loss is small.
  const solid = new Map();
  for (const c of list) if (c.verdict === 'can' && c.places[0].kind !== 'hook') solid.set(norm(c.command), c);
  const suppressed = [];
  const findings = [];
  for (const c of list) {
    if (c.verdict !== 'never') continue;
    const f = c.finding;
    const twin = solid.get(norm(c.command)) ?? list.find((x) => x.verdict === 'can' && x.file === c.file && x.line === c.line && x.places[0].kind !== 'hook');
    if (twin && c.places[0].kind !== 'hook' && f.confidence !== 'low' && !ABOUT_THE_FILE.has(f.rule)) {
      f.confidence = f.confidence === 'high' ? 'medium' : 'low';
      f.notes = [...f.notes, `the same command can fail in job ${twin.places[0].job}`];
    }
    // "Report everything || true", then "fail on critical" with the same tool.
    const strict = !twin && f.confidence !== 'low' && ['or-true', 'continue-on-error', 'exit-zero'].includes(f.rule) && ['audit', 'lint'].includes(c.category)
      && list.find((x) => x.verdict === 'can' && x.category === c.category && x.places[0].job === c.places[0].job && x.places[0].file === c.places[0].file && tool(x.command) === tool(c.command));
    if (strict) {
      f.confidence = 'low';
      f.notes = [...f.notes, 'another step in this job runs the same tool and can fail'];
    }
    const reason = suppression(repo, f);
    if (reason) {
      suppressed.push({ rule: f.rule, file: f.file, line: f.line, command: c.command, reason });
      c.suppressed = reason;
      continue;
    }
    const rule = RULES[f.rule];
    findings.push({
      rule: f.rule, title: rule.title, confidence: f.confidence, declared: f.declared, file: f.file, line: f.line, source: f.source,
      command: c.command, category: c.category, checkFile: c.file, checkLine: c.line, via: c.via, places: c.places,
      why: rule.why(f.detail ?? {}), fix: rule.fix(f.detail ?? {}), notes: f.notes, proof: f.proof, check: c,
    });
  }
  const seenTrap = new Set();
  for (const t of gh.traps) {
    const id = `${t.file}:${t.line}`;
    if (seenTrap.has(id)) continue;
    seenTrap.add(id);
    const reason = suppression(repo, t);
    if (reason) { suppressed.push({ rule: t.rule, file: t.file, line: t.line, command: t.where, reason }); continue; }
    const rule = RULES[t.rule];
    findings.push({ rule: t.rule, title: rule.title, confidence: t.confidence, declared: false, file: t.file, line: t.line, source: t.source, command: t.where, category: 'condition', checkFile: t.file, checkLine: t.line, via: [], places: [{ file: t.file, kind: 'github', job: t.job, step: t.where, line: t.line }], why: rule.why(t.detail), fix: rule.fix(t.detail), notes: [] });
  }

  if (opts.prove) for (const f of findings) f.simulation = prove(f);
  const solidOnes = findings.filter((f) => f.simulation?.status !== 'refuted');
  const out = groupByLine(solidOnes)
    .sort((a, b) => RANK[a.confidence] - RANK[b.confidence] || (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line));
  const refuted = findings.length - solidOnes.length;

  // A job with continue-on-error still turns red itself, only the run does not.
  const soft = new Set(out.filter((f) => f.confidence !== 'low' && RUN_ONLY.has(f.rule)).flatMap((f) => f.members));
  const shown = new Set(out.filter((f) => f.confidence !== 'low' && f.check && !RUN_ONLY.has(f.rule)).flatMap((f) => f.members));
  return {
    root: repo.root,
    files: [...gh.files, ...gl.files, ...hooks.files, ...local.files],
    hasCi,
    total: list.length,
    never: shown.size,
    jobOnly: soft.size,
    checks: list.map((c) => ({ command: c.command, category: c.category, file: c.file, line: c.line, via: c.via, places: c.places, verdict: c.suppressed ? 'suppressed' : c.verdict === 'never' ? (shown.has(c) ? 'never' : soft.has(c) ? 'job-only' : 'never-low') : c.verdict })),
    findings: out.map(({ proof: _p, check: _c, members: _m, ...f }) => f),
    suppressed,
    refuted,
    notes: gh.notes.concat(gl.notes),
  };
}

const NOT_SHELL = 'this is a rule of the CI service or the tool, not shell logic';

function prove(f) {
  if (!f.proof) return { status: 'not-simulated', reason: NOT_SHELL };
  const { ast, target, frame } = f.proof;
  if (frame.pwsh || frame.origin === 'pwsh') return { status: 'not-simulated', reason: 'PowerShell steps are not simulated' };
  return simulate(ast, target, frame);
}
