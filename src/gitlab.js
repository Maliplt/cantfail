// GitLab CI: .gitlab-ci.yml of this repository (includes are not fetched).
// The runner joins `script` lines into one shell script with errexit and,
// where the shell knows it, pipefail.

import { analyzeScript } from './analyze.js';
import { commentsNear, settle } from './settle.js';
import { readYaml } from './yaml.js';

const NOT_JOBS = new Set(['stages', 'variables', 'workflow', 'include', 'default', 'image', 'services', 'cache', 'before_script', 'after_script', 'pages:deploy', 'types', 'spec']);
const FRAME = { shell: 'bash', errexit: true, pipefail: true, origin: 'gitlab', label: 'set -eo pipefail' };

export function analyzeGitLab(repo) {
  const file = '.gitlab-ci.yml';
  if (!repo.isFile(file)) return { checks: [], notes: [], files: [] };
  const text = repo.read(file) ?? '';
  const { docs, errors } = readYaml(text);
  const root = docs.at(-1);
  const notes = errors.length ? [`${file}:${errors[0].line}: not valid YAML`] : [];
  if (!root) return { checks: [], notes, files: [file] };
  const checks = [];

  const lookup = (job, key, depth = 0) => {
    const own = job.get(key);
    if (own || depth > 6) return own;
    for (const base of (job.get('extends')?.list() ?? []).reverse()) {
      const b = root.get(base);
      const v = b && lookup(b, key, depth + 1);
      if (v) return v;
    }
    return undefined;
  };
  const scriptText = (node) => {
    if (!node) return null;
    const items = node.kind === 'seq' ? node.items().flatMap((x) => (x.kind === 'seq' ? x.items() : [x])) : [node];
    const lines = [];
    const map = [];
    for (const it of items) {
      if (it.tag?.startsWith('!') || it.text === undefined) continue;
      const lm = it.lineMap();
      it.text.replace(/\n$/, '').split('\n').forEach((l, i) => { lines.push(l); map.push(lm(i + 1)); });
    }
    return { text: lines.join('\n'), lineOf: (l) => map[l - 1] ?? node.line };
  };

  for (const { key: id, value: job } of root.entries()) {
    if (NOT_JOBS.has(id) || id.startsWith('.') || job.kind !== 'map') continue;
    const where = { file, kind: 'gitlab', workflow: file, job: id };
    const body = scriptText(lookup(job, 'script'));
    let leaves = body ? analyzeScript(repo, { ...body, file, frame: FRAME, cwd: '' }) : [];
    const names = [id];
    leaves = leaves.map((l) => settle(l, { repo, names }));
    const allow = lookup(job, 'allow_failure');
    if (allow?.value === true) {
      const comments = commentsNear(text, allow.line, allow.line);
      leaves = leaves.map((l) => (l.verdict === 'never' ? l : settle({ ...l, verdict: 'never', finding: { rule: 'allow-failure', file, line: allow.line, source: 'allow_failure: true', detail: {} } }, { repo, names, comments })));
    }
    if (lookup(job, 'when')?.text === 'never') {
      leaves = leaves.map((l) => settle({ ...l, verdict: 'never', finding: { rule: 'never-runs', file, line: lookup(job, 'when').line, source: 'when: never', detail: { expr: 'when: never', what: 'job' } } }, { repo }));
    }
    const after = scriptText(lookup(job, 'after_script'));
    if (after) {
      for (const l of analyzeScript(repo, { ...after, file, frame: FRAME, cwd: '' })) {
        leaves.push(settle({ ...l, verdict: 'never', finding: { rule: 'after-script', file, line: l.line, source: l.command, detail: {} } }, { repo, names }));
      }
    }
    checks.push(...leaves.map((l) => ({ ...l, where, step: 'script' })));
  }
  return { checks, notes, files: [file] };
}
