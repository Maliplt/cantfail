// Git hooks that live in the repo: husky, simple-git-hooks, lefthook and
// local hooks of pre-commit. Only hooks that can stop a commit or push count.

import { analyzeScript } from './analyze.js';
import { settle } from './settle.js';
import { readYaml } from './yaml.js';

const BLOCKING = /^(pre-commit|pre-push|commit-msg|pre-merge-commit|prepare-commit-msg|pre-rebase)$/;

export function analyzeHooks(repo) {
  const checks = [];
  const files = [];
  const add = (file, hook, leaves) => {
    if (!files.includes(file)) files.push(file);
    for (const l of leaves) checks.push({ ...settle(l, { repo, names: [hook] }), where: { file, kind: 'hook', workflow: file, job: hook }, step: hook });
  };

  // husky runs hook files with `sh -e`.
  for (const f of repo.files.filter((x) => /^(?:[^/]+\/)?\.husky\/[^/]+$/.test(x))) {
    const hook = f.split('/').pop();
    if (!BLOCKING.test(hook)) continue;
    add(f, hook, analyzeScript(repo, { text: repo.read(f) ?? '', file: f, lineOf: (l) => l, cwd: '', frame: { shell: 'sh', errexit: true, pipefail: false, origin: 'husky', label: 'sh -e' } }));
  }

  const pkg = repo.pkg('');
  const inPkg = { ...(pkg?.json.husky?.hooks ?? {}), ...(typeof pkg?.json['simple-git-hooks'] === 'object' ? pkg.json['simple-git-hooks'] : {}) };
  for (const [hook, cmd] of Object.entries(inPkg)) {
    if (!BLOCKING.test(hook) || typeof cmd !== 'string') continue;
    const line = (repo.read(pkg.file) ?? '').split('\n').findIndex((l) => l.includes(`"${hook}"`)) + 1 || 1;
    add(pkg.file, hook, analyzeScript(repo, { text: cmd, file: pkg.file, lineOf: () => line, cwd: '', frame: { shell: 'sh', errexit: false, pipefail: false, origin: 'hook' } }));
  }

  for (const f of ['lefthook.yml', 'lefthook.yaml', '.lefthook.yml', '.lefthook.yaml']) {
    if (!repo.isFile(f)) continue;
    const root = readYaml(repo.read(f) ?? '').docs[0];
    for (const { key: hook, value } of root?.entries() ?? []) {
      if (!BLOCKING.test(hook)) continue;
      const cmds = [...(value.get('commands')?.entries() ?? []).map((e) => e.value), ...(value.get('jobs')?.items() ?? [])];
      for (const c of cmds) {
        const run = c.get('run');
        if (!run?.text) continue;
        const root_ = c.get('root')?.text;
        add(f, hook, analyzeScript(repo, { text: run.text, file: f, lineOf: run.lineMap(), cwd: root_ ? root_.replace(/\/$/, '') : '', frame: { shell: 'sh', errexit: false, pipefail: false, origin: 'hook' } }));
      }
    }
  }

  const pc = '.pre-commit-config.yaml';
  if (repo.isFile(pc)) {
    const root = readYaml(repo.read(pc) ?? '').docs[0];
    for (const r of root?.get('repos')?.items() ?? []) {
      if (r.get('repo')?.text !== 'local') continue;
      for (const h of r.get('hooks')?.items() ?? []) {
        const entry = h.get('entry');
        if (!entry?.text || h.get('stages')?.list().join() === 'manual') continue;
        const args = h.get('args')?.list() ?? [];
        add(pc, h.get('id')?.text ?? 'local hook', analyzeScript(repo, { text: [entry.text, ...args.map((a) => (/^[\w./=:@,-]+$/.test(a) ? a : `'${a.replace(/'/g, "'\\''")}'`))].join(' '), file: pc, lineOf: entry.lineMap(), cwd: '', frame: { shell: 'sh', errexit: true, pipefail: true, origin: 'hook' } }));
      }
    }
  }
  return { checks, files };
}
