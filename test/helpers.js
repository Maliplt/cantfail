import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scan } from '../src/index.js';

export const BIN = fileURLToPath(new URL('../bin/cantfail.js', import.meta.url));

/** Writes files into a fresh temp folder and removes it after the test. */
export function repo(t, files, name = 'ışık klasörü') {
  const base = mkdtempSync(path.join(tmpdir(), 'cantfail-test-'));
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
  const dir = path.join(base, name);
  mkdirSync(dir);
  for (const [f, text] of Object.entries(files)) {
    const full = path.join(dir, f);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, typeof text === 'object' && !Buffer.isBuffer(text) ? JSON.stringify(text, null, 2) : text);
  }
  return dir;
}

export const wf = (steps, job = '') => `on: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n${job}    steps:\n${steps}`;

/** Runs a workflow with these steps; returns "rule:confidence" of each finding. */
export function rules(t, steps, extra = {}, job = '') {
  const r = scan(repo(t, { '.github/workflows/ci.yml': wf(steps, job), ...extra }));
  return r.findings.map((f) => `${f.rule}:${f.confidence}`);
}

export function cli(args, opts = {}) {
  const env = { ...process.env, ...opts.env };
  delete env.FORCE_COLOR;
  if (opts.env?.FORCE_COLOR) env.FORCE_COLOR = opts.env.FORCE_COLOR;
  return spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', cwd: opts.cwd, env, windowsHide: true });
}
