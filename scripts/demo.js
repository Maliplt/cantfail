// Builds a small demo repo in a temp folder and runs cantfail on it.
// Used for the README. Run: npm run demo -- [options for cantfail]
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const FILES = {
  '.github/workflows/ci.yml': `name: ci
on: [push, pull_request]
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: npm ci
      - run: npm run build
      - run: npm test | tee test.log
      - run: docker rm -f test-db || true
  quality:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: npm ci
      - run: npm run lint
      - run: npm run typecheck
      - run: ./scripts/audit.sh
  all-green:
    needs: [test, quality]
    if: always()
    runs-on: ubuntu-latest
    steps:
      - run: echo "all good"
`,
  'package.json': `{
  "name": "demo",
  "scripts": {
    "build": "vite build",
    "test": "vitest run",
    "lint": "eslint . || true",
    "typecheck": "tsc --noEmit"
  }
}
`,
  'scripts/audit.sh': '#!/bin/bash\nnpm audit --audit-level=high\necho "audit finished"\n',
};

const dir = mkdtempSync(path.join(tmpdir(), 'cantfail-demo-'));
try {
  for (const [f, text] of Object.entries(FILES)) {
    mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    writeFileSync(path.join(dir, f), text);
  }
  const bin = fileURLToPath(new URL('../bin/cantfail.js', import.meta.url));
  process.exitCode = spawnSync(process.execPath, [bin, dir, ...process.argv.slice(2)], { stdio: 'inherit' }).status ?? 1;
} finally {
  rmSync(dir, { recursive: true, force: true });
}
