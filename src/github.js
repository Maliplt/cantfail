// GitHub Actions: workflows and local composite actions.

import { CHECK_ACTIONS, analyzeScript, isNoop } from './analyze.js';
import { readCondition } from './expr.js';
import { globToRegExp } from './glob.js';
import { analyzePowerShell } from './powershell.js';
import { joinRel } from './repo.js';
import { commentsNear, settle } from './settle.js';
import { readYaml } from './yaml.js';

const GATE_NAME = /^(?:ci|all|required|status|gate|success|pass(?:ed)?|done|complete[d]?|finish(?:ed)?|final|checks?|results?|summary|conclusion|ok|green|merge|ready|verify|validate|tests?|build|lint)(?:$|[-_ :/(])|success|passed|gate|complete|\bdone\b|required|all[-_ ]?(?:checks|jobs|tests|green|passed)|all-?s?-?green|ci[-_ ]?(?:ok|done|pass|status|result|finish)|status[-_ ]check/i;

/** How a run step is started. null = not a shell we can read. */
export function shellFrame(shell, windows) {
  const base = { origin: 'github' };
  if (!shell) {
    if (windows) return { ...base, pwsh: true, label: 'pwsh' };
    return { ...base, shell: 'bash', errexit: true, pipefail: false, implicit: true, label: 'bash -e {0}' };
  }
  const s = shell.trim();
  if (s === 'bash') return { ...base, shell: 'bash', errexit: true, pipefail: true, label: 'bash --noprofile --norc -eo pipefail {0}' };
  if (s === 'sh') return { ...base, shell: 'sh', errexit: true, pipefail: false, label: 'sh -e {0}' };
  if (/^(pwsh|powershell)\b/.test(s)) return { ...base, pwsh: true, label: s };
  if (/^(cmd|python|node|perl|ruby|deno|Rscript|julia|php)\b/i.test(s)) return null;
  const w = s.split(/\s+/);
  const at = w.findLastIndex((x) => /(^|[\\/])(bash|sh|zsh|dash)(\.exe)?$/.test(x));
  if (at < 0) return { ...base, shell: 'bash', errexit: true, pipefail: true, label: s }; // msys2 {0}, wsl-bash {0}: be careful, assume the strict case
  const flags = w.slice(at + 1).filter((x) => x !== '{0}');
  const shorts = flags.filter((x) => /^-[a-z]/i.test(x)).join('');
  return {
    ...base,
    shell: /bash|zsh/.test(w[at]) ? 'bash' : 'sh',
    errexit: /e/.test(shorts) || flags.includes('errexit'),
    pipefail: flags.includes('pipefail'),
    label: s,
  };
}

function isWindows(job) {
  const r = job.get('runs-on');
  if (!r) return false;
  const texts = r.kind === 'map' ? r.get('labels')?.list() ?? [] : r.list();
  const joined = texts.join(' ');
  const m = /\$\{\{\s*matrix\.([\w-]+)(?:\.([\w-]+))?\s*\}\}/.exec(joined);
  if (!m) return /windows/i.test(joined) && !joined.includes('${{');
  const values = [];
  const take = (n) => {
    if (!n) return;
    const v = m[2] ? n.get(m[2]) : n;
    if (v?.text !== undefined) values.push(v.text);
    else values.push('?');
  };
  const matrix = job.get('strategy', 'matrix');
  for (const x of matrix?.get(m[1])?.items() ?? []) take(x);
  for (const x of matrix?.get('include')?.items() ?? []) if (x.get(m[1])) take(x.get(m[1]));
  return values.length > 0 && values.every((v) => /windows/i.test(v));
}

const sourceOf = (node) => {
  const r = node?.n?.range;
  return r ? node.file.text.slice(r[0], r[2] ?? r[1]) : '';
};
const endLine = (node) => {
  const r = node?.n?.range;
  return r ? node.file.lines.linePos(Math.max(r[0], r[1] - 1)).line : 1;
};

/** true / false / null (depends on something) */
function flag(node) {
  if (!node) return false;
  if (typeof node.value === 'boolean') return node.value;
  const c = readCondition(node.text ?? '');
  return c.kind === 'true' ? true : c.kind === 'false' ? false : null;
}

/** Jobs that commit what a tool changed: there a formatter may fail. */
const REPAIRS = /\bgit\s+(?:-c \S+ )*(?:commit|push|add)\b|create-pull-request|git-auto-commit|autofix-ci|add-and-commit|format-patch|createCommitOnBranch/;

/** Steps of a job or a composite action. */
function analyzeSteps(repo, o) {
  const { steps, file, text } = o;
  const out = [];
  const traps = [];
  const sources = steps.map(sourceOf);
  steps.forEach((step, i) => {
    if (step.kind !== 'map') return;
    const ifNode = step.get('if');
    const cond = ifNode ? readCondition(ifNode.text ?? '') : { kind: 'dynamic', expr: '' };
    const label = step.get('name')?.text ?? step.get('id')?.text ?? step.get('uses')?.text ?? (step.get('run')?.text ?? '').trim().split('\n')[0];
    // A comment above the previous step often talks about both.
    const before = i > 0 ? commentsNear(text, steps[i - 1].line, steps[i - 1].line - 1) : [];
    const comments = [...commentsNear(text, step.line, endLine(step)), ...before];
    if (cond.kind === 'text') traps.push(trap(file, step.entry('if'), cond, label));

    let leaves = [];
    const run = step.get('run');
    const uses = step.get('uses')?.text;
    const cwd = resolveCwd(step.get('working-directory')?.text ?? o.cwd);
    if (run?.text !== undefined) {
      const frame = shellFrame(step.get('shell')?.text ?? o.shell, o.windows);
      if (frame) {
        const args = { text: run.text, file, lineOf: run.lineMap(), cwd, frame, via: o.via };
        leaves = frame.pwsh ? analyzePowerShell(repo, args) : analyzeScript(repo, args);
      }
    } else if (uses?.startsWith('./')) {
      leaves = localAction(repo, uses, o);
    } else if (uses) {
      leaves = checkAction(step, uses, file, o.via);
      // Actions that take a command line.
      const line = /^nick-(?:fields|invision)\/retry@/.test(uses) ? step.get('with', 'command')
        : /^actions-rs\/cargo@/.test(uses) ? step.get('with', 'command') : null;
      if (line?.text) {
        const cargo = uses.startsWith('actions-rs') ? `cargo ${line.text} ${step.get('with', 'args')?.text ?? ''}` : line.text;
        leaves = analyzeScript(repo, { text: cargo, file, lineOf: line.lineMap(), cwd, via: o.via, frame: { shell: 'bash', errexit: true, pipefail: true, origin: 'github', label: 'the retry action' } });
      }
    }
    // Steps that only run after something failed cannot make a green run red.
    if (/\b(failure|cancelled)\s*\(\s*\)/.test(cond.expr) && !/success\s*\(|always\s*\(|!\s*(cancelled|failure)\s*\(/.test(cond.expr)) return;
    if (/\.outcome\s*==\s*'failure'/.test(cond.expr) && !/\|\|/.test(cond.expr)) return;

    const id = step.get('id')?.text;
    const later = [...sources.slice(i + 1), o.after ?? ''].join('\n');
    const coe = step.entry('continue-on-error');
    if (coe && flag(coe.value) === true) {
      const id_ = id?.replace(/[^\w-]/g, '\\$&');
      const outcome = id && new RegExp(`steps\\.${id_}\\.out(?:come|puts)|steps\\[['"]${id_}['"]\\]`).test(later);
      const conclusion = id && new RegExp(`steps\\.${id_}\\.conclusion`).test(later);
      leaves = leaves.map((l) => {
        if (l.verdict === 'never') return l;
        if (outcome) return { ...l, verdict: 'maybe' };
        return { ...l, verdict: 'never', finding: { rule: 'continue-on-error', file, line: coe.keyLine, source: 'continue-on-error: true', detail: { id, conclusion } } };
      });
    }
    if (cond.kind === 'false') {
      leaves = leaves.map((l) => ({ ...l, verdict: 'never', finding: neverRuns(file, step.entry('if'), 'step') }));
    }
    const names = [step.get('name')?.text, id];
    for (const l of leaves) out.push(settle({ ...l, step: short(label), stepLine: step.line }, { repo, names: [...names, ...(o.names ?? [])], comments, later, repairs: REPAIRS.test(`${sources[i]}\n${later}`) || /autofix/i.test((o.names ?? []).join(' ')) }));
  });
  return { leaves: out, traps };
}

const short = (s) => { const t = String(s).replace(/\s+/g, ' ').trim(); return t.length > 60 ? `${t.slice(0, 59)}…` : t; };

function neverRuns(file, entry, what) {
  return { rule: 'never-runs', file, line: entry.keyLine, source: `if: ${short(entry.value.text)}`, detail: { expr: short(entry.value.text), what } };
}

function trap(file, entry, cond, label) {
  const raw = entry.value.text;
  const inner = raw.trim();
  const only = /^\$\{\{((?:(?!\}\}).)*)\}\}$/s.exec(inner);
  const better = short(only ? only[1] : inner.replace(/\$\{\{\s*|\s*\}\}/g, ''));
  return { rule: 'always-true-if', file, line: entry.keyLine, source: `if: ${JSON.stringify(raw).slice(1, -1).slice(0, 90)}`, detail: { space: !!only, better }, where: short(label), confidence: only ? 'low' : 'high', notes: [], declared: false };
}

function resolveCwd(dir) {
  if (!dir) return '';
  const d = dir.replace(/^\$\{\{\s*github\.workspace\s*\}\}\/?/, '').replace(/^\$GITHUB_WORKSPACE\/?/, '');
  return joinRel('', d);
}

function localAction(repo, uses, o) {
  const dir = joinRel('', uses);
  if (dir === null || o.depth > 4 || o.via?.includes(uses)) return [];
  const file = [`${dir ? `${dir}/` : ''}action.yml`, `${dir ? `${dir}/` : ''}action.yaml`].find((f) => repo.isFile(f));
  if (!file) return [];
  const text = repo.read(file);
  const doc = readYaml(text).docs[0];
  const steps = doc?.get('runs', 'steps')?.items();
  if (!steps) return [];
  return analyzeSteps(repo, { steps, file, text, cwd: '', shell: undefined, windows: false, via: [...(o.via ?? []), uses], depth: (o.depth ?? 0) + 1 }).leaves;
}

function checkAction(step, uses, file, via) {
  const hit = CHECK_ACTIONS.find(([re]) => re.test(uses));
  if (!hit?.[1]) return [];
  const e = step.entry('uses');
  const leaf = { command: `uses: ${uses.replace(/@.*/, '')}`, category: hit[1], file, line: e.keyLine, via, verdict: 'can' };
  const zero = (entry, flagText) => ({ ...leaf, verdict: 'never', finding: { rule: 'exit-zero', file, line: entry.keyLine, source: `${entry.key}: ${short(entry.value.text)}`, detail: { flag: flagText } } });
  const args = step.get('with')?.entry('args');
  if (/golangci/.test(uses) && /--issues-exit-code[= ]0\b/.test(args?.value.text ?? '')) return [zero(args, '--issues-exit-code=0')];
  const warn = step.get('with')?.entry('warn-only');
  if (/dependency-review/.test(uses) && warn && flag(warn.value) === true) return [zero(warn, 'warn-only: true')];
  const dis = step.get('env')?.entry('DISABLE_ERRORS');
  if (/super-linter|megalinter/.test(uses) && dis && flag(dis.value) === true) return [zero(dis, 'DISABLE_ERRORS: true')];
  if (/ruff-action|psf\/black/.test(uses)) {
    const a = step.get('with')?.entry('args') ?? step.get('with')?.entry('options');
    if (/--exit-zero/.test(a?.value.text ?? '')) return [zero(a, '--exit-zero')];
  }
  return [leaf];
}

/** Is there a check in one of the jobs this job waits for? */
function needsChecks(job, jobs, repo, seen = new Set()) {
  return (job.get('needs')?.list() ?? []).some((id) => {
    const j = jobs.find((x) => x.key === id)?.value;
    if (!j || seen.has(id)) return false;
    seen.add(id);
    const name = `${id} ${j.get('name')?.text ?? ''} ${j.get('uses')?.text ?? ''}`;
    if (/test|lint|check|build|type|audit|spec|verify|e2e|quality|node|matrix/i.test(name) && !/checkout/.test(name)) return true;
    const steps = j.get('steps')?.items() ?? [];
    if (steps.length && analyzeSteps(repo, { steps, file: '', text: '', cwd: '', windows: false, via: [] }).leaves.length) return true;
    return needsChecks(j, jobs, repo, seen);
  });
}

/** Summary jobs: `needs: [...]` and nothing else to do. */
function gate(jobId, job, file, leaves, guards, hasDependents) {
  const needs = job.get('needs')?.list() ?? [];
  const steps = job.get('steps')?.items() ?? [];
  if (!needs.length || !steps.length) return null;
  const src = sourceOf(job);
  const name = `${jobId} ${job.get('name')?.text ?? ''}`;
  const named = GATE_NAME.test(jobId) || GATE_NAME.test(job.get('name')?.text ?? '');
  const runs = steps.map((s) => s.get('run')?.text);
  const trivial = runs.every((r) => r !== undefined && isNoop(r));
  const ifText = job.get('if')?.text ?? '';
  const notOnFailure = /!\s*failure\s*\(/.test(ifText);
  // `if: failure()` jobs only announce something.
  if (/(?<!!\s*)failure\s*\(/.test(ifText.replace(/!\s*failure\s*\(\s*\)/g, '')) && !/always\s*\(|success\s*\(/.test(ifText)) return null;
  const always = !notOnFailure && /always\s*\(\s*\)|!\s*cancelled\s*\(\s*\)|failure\s*\(\s*\)/.test(ifText);
  const stepText = steps.map(sourceOf).join('\n');
  const envText = sourceOf(job.get('env'));
  const readsResult = /needs\s*(?:\.\s*[\w*-]+|\[[^\]]+\])\s*\.\s*result|toJSON\s*\(\s*needs\s*\)/i.test(`${stepText}\n${envText}`);
  const reads = /needs\s*[.[)]/i.test(`${stepText}\n${envText}`);
  const canExit = /exit\s+[1-9$"']|alls-green|core\.setFailed|exit\(1\)|merge-gatekeeper|\bfalse\b/.test(stepText);
  const line = job.get('needs') ? job.entry('needs').keyLine : job.line;
  const who = needs.length === 1 ? `\`${needs[0]}\`` : `a job in \`needs\` (${needs.slice(0, 3).join(', ')}${needs.length > 3 ? ', …' : ''})`;
  const leaf = { command: `job ${jobId}`, category: 'gate', file, line, via: [], step: 'summary job', stepLine: line };
  const never = (rule, detail, confidence) => ({ ...leaf, verdict: 'never', finding: { rule, file, line, source: `needs: [${needs.slice(0, 4).join(', ')}${needs.length > 4 ? ', …' : ''}]`, detail, confidence } });

  if (/needs\s*[.[]/.test(ifText) && !readsResult) return null; // the job asks for the results before it starts
  if (always) {
    if (reads) return readsResult && canExit ? { ...leaf, verdict: 'can' } : null;
    if (trivial && !/\bfailure\s*\(/.test(stepText)) return never('gate-ignores-needs', { needs: who.replace(/^a job/, 'every job') }, named ? 'high' : 'medium');
    if (named && !leaves.length && runs.every((r) => r !== undefined) && !/\bgh\s|curl|api\.github|failure\s*\(|needs/.test(stepText.replace(/#.*/g, '')) && steps.length <= 2 && !/download|upload|report|coverage|deploy|publish|notif|clean/i.test(stepText + name)) {
      return never('gate-ignores-needs', { needs: who.replace(/^a job/, 'every job') }, 'medium');
    }
    return null;
  }
  const plain = steps.every((x) => x.get('run') || /alls-green/.test(x.get('uses')?.text ?? ''));
  const tests = steps.some((x) => { const t = sourceOf(x); return /needs\s*(?:\.\s*[\w*-]+|\[[^\]]+\])\s*\.\s*result|toJSON\s*\(\s*needs/i.test(`${t}${envText}`) && /exit\s+[1-9]|alls-green|exit\(1\)/.test(t); });
  if (readsResult && plain && tests && !leaves.length && !/needs\s*[.[]/.test(ifText)) return never('gate-skipped', { needs: who, reads: true }, 'high');
  if (trivial && !reads && (!ifText || notOnFailure)) return never('gate-skipped', { needs: who, reads: false }, hasDependents || !guards ? 'low' : !named || ifText ? 'medium' : 'high');
  return null;
}

const generatedNote = (f) => ({ ...f, confidence: 'low', notes: [...(f.notes ?? []), 'this file is generated'] });

/** Can any trigger of this workflow match something? */
function triggers(repo, on) {
  if (!on || on.kind !== 'map') return null;
  const events = on.entries();
  if (!events.length) return null;
  const { default: def, known } = repo.branches;
  const reasons = [];
  for (const e of events) {
    if (!['push', 'pull_request', 'pull_request_target'].includes(e.key) || e.value.kind !== 'map') return null;
    const paths = e.value.entry('paths');
    const branches = e.value.entry('branches');
    if (e.value.get('tags')) return null;
    let dead = null;
    if (paths && repo.tracked) {
      const list = paths.value.list();
      const yes = list.filter((p) => !p.startsWith('!'));
      const res = yes.map((p) => globToRegExp(p.replace(/^\//, ''), { github: true }));
      if (yes.length && !repo.files.some((f) => res.some((r) => r.test(f)))) {
        dead = { kind: 'paths', line: paths.keyLine, source: `paths: [${yes.slice(0, 3).join(', ')}]`, confidence: 'high', text: `No file in this repository matches \`paths\` (${yes.slice(0, 3).join(', ')}), so \`${e.key}\` never starts it.` };
      }
    }
    if (!dead && branches && def) {
      const list = branches.value.list().filter((b) => !b.startsWith('!'));
      const literal = list.length > 0 && list.every((b) => !/[*?+[\]{}$]/.test(b));
      const none = literal && !list.some((b) => b === def || known.includes(b));
      const renamed = (def === 'main' && list.join() === 'master') || (def === 'master' && list.join() === 'main');
      const sure = known.length > 1 || renamed; // a shallow clone knows one branch only
      if (none && sure) dead = { kind: 'branches', line: branches.keyLine, source: `branches: [${list.join(', ')}]`, branch: def, confidence: 'medium', text: `\`${e.key}\` only listens to ${list.map((b) => `\`${b}\``).join(', ')}, but the default branch is \`${def}\` and no such branch was found.` };
    }
    if (!dead) return null;
    reasons.push(dead);
  }
  return reasons[0];
}

/**
 * @param {import('./repo.js').Repo} repo
 * @returns {{checks: object[], traps: object[], notes: string[], files: string[]}}
 */
export function analyzeGitHub(repo) {
  const files = repo.files.filter((f) => /^\.github\/workflows\/[^/]+\.ya?ml$/i.test(f)).sort();
  const checks = [];
  const traps = [];
  const notes = [];
  for (const file of files) {
    const text = repo.read(file);
    if (text === null) continue;
    const { docs, errors } = readYaml(text);
    const wf = docs[0];
    if (errors.length) notes.push(`${file}:${errors[0].line}: not valid YAML (${errors[0].message.replace(/ at line .*$/, '')})`);
    if (!wf || wf.kind !== 'map') continue;
    const on = wf.get('on') ?? wf.get('true');
    const dead = triggers(repo, on);
    const wfName = wf.get('name')?.text;
    const generated = /^#.*(?:generated by|auto-?generated|do not edit)/im.test(text.slice(0, 20000));
    const jobs = wf.get('jobs')?.entries() ?? [];
    for (const { key: jobId, keyLine, value: job } of jobs) {
      if (job.kind !== 'map') continue;
      const jobName = job.get('name')?.text;
      const steps = job.get('steps')?.items() ?? [];
      const ifNode = job.get('if');
      const cond = ifNode ? readCondition(ifNode.text ?? '') : { kind: 'dynamic', expr: '' };
      const label = { file, kind: 'github', workflow: wfName ?? file, job: jobId };
      if (cond.kind === 'text') traps.push({ ...trap(file, job.entry('if'), cond, `job ${jobId}`), job: jobId });
      const res = analyzeSteps(repo, {
        steps, file, text, windows: isWindows(job), via: [],
        shell: job.get('defaults', 'run', 'shell')?.text ?? wf.get('defaults', 'run', 'shell')?.text,
        cwd: job.get('defaults', 'run', 'working-directory')?.text ?? wf.get('defaults', 'run', 'working-directory')?.text,
        names: [jobId, jobName, wfName],
        after: sourceOf(job.get('outputs')),
      });
      traps.push(...res.traps.map((t) => ({ ...t, job: jobId })));
      if (generated) for (let i = 0; i < traps.length; i++) if (traps[i].file === file && traps[i].confidence !== 'low') traps[i] = generatedNote(traps[i]);
      let { leaves } = res;
      const g = gate(jobId, job, file, leaves, needsChecks(job, jobs, repo), jobs.some((j) => j.value.kind === 'map' && (j.value.get('needs')?.list() ?? []).includes(jobId)));
      if (g) leaves.push(settle(g, { repo }));

      const coe = job.entry('continue-on-error');
      if (coe && flag(coe.value) === true) {
        const comments = [...commentsNear(text, coe.keyLine, coe.keyLine), ...commentsNear(text, keyLine, keyLine)];
        leaves = leaves.map((l) => (l.verdict === 'never' ? l : settle({ ...l, verdict: 'never', finding: { rule: 'job-continue-on-error', file, line: coe.keyLine, source: 'continue-on-error: true', detail: {} } }, { repo, names: [l.step, jobId, jobName, wfName], comments })));
      }
      if (cond.kind === 'false') {
        leaves = leaves.map((l) => settle({ ...l, verdict: 'never', finding: neverRuns(file, job.entry('if'), 'job') }, { repo }));
      }
      if (dead) {
        leaves = leaves.map((l) => settle({ ...l, verdict: 'never', finding: { rule: 'never-triggered', file, line: dead.line, source: dead.source, detail: dead, confidence: dead.confidence } }, { repo }));
      }
      if (generated) for (const l of leaves) if (l.finding) l.finding = generatedNote(l.finding);
      checks.push(...leaves.map((l) => ({ ...l, where: label })));
    }
  }
  return { checks, traps, notes, files };
}
