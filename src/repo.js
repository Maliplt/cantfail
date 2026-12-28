// Read-only view of the repository: file list, cached texts, package.json
// scripts with line numbers, workspaces, default branch.

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { anyMatch } from './glob.js';
import { readYaml } from './yaml.js';

const SKIP_DIRS = new Set(['node_modules', '.git', '.hg', '.svn', '.venv', 'venv', '.next', '.turbo', '.cache', '__pycache__', 'vendor']);
const MAX_FILES = 300000;

export const slash = (p) => p.replace(/\\/g, '/');

/** Joins repo-relative paths; null when it leaves the repo. */
export function joinRel(base, rel) {
  if (base === null || rel === undefined || rel === null) return null;
  if (/^([A-Za-z]:)?[\\/]/.test(rel) || /[$`~]/.test(rel)) return null;
  const out = path.posix.normalize(path.posix.join(base || '.', slash(rel)));
  if (out === '..' || out.startsWith('../')) return null;
  return out === '.' ? '' : out.replace(/\/$/, '');
}

/** Windows looks for a bare `git` in the scanned folder first. Never run that one. */
function findGit() {
  if (process.platform !== 'win32') return 'git';
  return (process.env.PATH || '').split(path.delimiter)
    .filter((d) => path.isAbsolute(d)).map((d) => path.join(d, 'git.exe')).find((f) => existsSync(f)) ?? null;
}

export class Repo {
  constructor(root) {
    this.root = path.resolve(root);
    this.real = realpathSync(this.root);
    this.texts = new Map();
    this.pkgs = new Map();
    this.makefiles = new Map();
    this.scripts = new Map();
    this.fileList = null;
    this.tracked = false;
  }

  /** All files, repo-relative with forward slashes. */
  get files() {
    if (this.fileList) return this.fileList;
    const git = existsSync(path.join(this.root, '.git')) ? findGit() : null;
    if (git) {
      // core.fsmonitor in a downloaded .git/config would be a program to start.
      const r = spawnSync(git, ['-c', 'core.fsmonitor=false', '-c', 'core.quotepath=off', 'ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
        cwd: this.root, encoding: 'utf8', maxBuffer: 1 << 28, windowsHide: true, timeout: 60000,
      });
      if (r.status === 0 && r.stdout) {
        this.tracked = true;
        this.fileList = r.stdout.split('\0').filter(Boolean);
        return this.fileList;
      }
    }
    const out = [];
    const walk = (dir) => {
      let list;
      try { list = readdirSync(path.join(this.root, dir), { withFileTypes: true }); } catch { return; }
      for (const e of list) {
        if (out.length >= MAX_FILES) return;
        const rel = dir ? `${dir}/${e.name}` : e.name;
        if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) walk(rel); }
        else if (e.isFile()) out.push(rel);
      }
    };
    walk('');
    this.fileList = out;
    return out;
  }

  isFile(rel) {
    if (rel === null) return false;
    try { return statSync(path.join(this.root, rel)).isFile(); } catch { return false; }
  }

  isDir(rel) {
    if (rel === null) return false;
    try { return statSync(path.join(this.root, rel)).isDirectory(); } catch { return false; }
  }

  /** @returns {string|null} text without BOM and CR */
  read(rel) {
    if (rel === null) return null;
    if (this.texts.has(rel)) return this.texts.get(rel);
    let text = null;
    try {
      // A link may lead out of the repository, or to a device that never ends.
      const f = realpathSync(path.join(this.root, rel));
      const inside = path.relative(this.real, f);
      const stat = statSync(f);
      if (stat.isFile() && stat.size < 5e6 && !/^\.\.(?:[\\/]|$)/.test(inside) && !path.isAbsolute(inside)) {
        const buf = readFileSync(f);
        if (buf[0] === 0xff && buf[1] === 0xfe) text = buf.toString('utf16le');
        else text = buf.toString('utf8');
        text = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
      }
    } catch { /* unreadable: null */ }
    this.texts.set(rel, text);
    return text;
  }

  line(rel, n) {
    return this.read(rel)?.split('\n')[n - 1] ?? '';
  }

  /** @param {string} dir @returns {Pkg|null} package.json in exactly this folder */
  pkg(dir) {
    if (dir === null) return null;
    if (this.pkgs.has(dir)) return this.pkgs.get(dir);
    const file = dir ? `${dir}/package.json` : 'package.json';
    const text = this.read(file);
    let pkg = null;
    if (text) {
      try {
        const json = JSON.parse(text);
        if (json && typeof json === 'object') {
          const lines = scriptLines(text);
          const scripts = new Map();
          for (const [k, v] of Object.entries(json.scripts ?? {})) {
            if (typeof v === 'string') scripts.set(k, { name: k, text: v, line: lines.get(k) ?? 1 });
          }
          pkg = { dir, file, name: json.name, scripts, json };
        }
      } catch { /* invalid JSON: not our job */ }
    }
    this.pkgs.set(dir, pkg);
    return pkg;
  }

  /** Nearest package.json at or above `dir`, as npm looks it up. */
  nearestPkg(dir) {
    for (let d = dir; d !== null; ) {
      const p = this.pkg(d);
      if (p) return p;
      if (d === '') return null;
      d = d.includes('/') ? d.slice(0, d.lastIndexOf('/')) : '';
    }
    return null;
  }

  /** Workspace packages, without the root. */
  get workspaces() {
    if (this.ws) return this.ws;
    let globs = [];
    const root = this.pkg('');
    const w = root?.json.workspaces;
    if (Array.isArray(w)) globs = w;
    else if (Array.isArray(w?.packages)) globs = w.packages;
    const pn = this.read('pnpm-workspace.yaml');
    if (pn) globs = readYaml(pn).docs[0]?.get('packages')?.list() ?? globs;
    if (!globs.length) {
      try { globs = JSON.parse(this.read('lerna.json') ?? '{}').packages ?? []; } catch { /* ignore */ }
    }
    if (!Array.isArray(globs)) globs = [];
    const yes = globs.filter((g) => typeof g === 'string' && !g.startsWith('!')).map((g) => g.replace(/^\.\//, '').replace(/\/$/, ''));
    const no = globs.filter((g) => typeof g === 'string' && g.startsWith('!')).map((g) => g.slice(1).replace(/^\.\//, ''));
    const dirs = this.files.filter((f) => f.endsWith('/package.json')).map((f) => f.slice(0, -13));
    this.ws = dirs
      .filter((d) => yes.some((g) => anyMatch(g, [d])) && !no.some((g) => anyMatch(g, [d])))
      .map((d) => this.pkg(d))
      .filter(Boolean);
    return this.ws;
  }

  /** Default branch and known branches from .git, without running git. */
  get branches() {
    if (this.br) return this.br;
    const git = path.join(this.root, '.git');
    const known = new Set();
    let def = null;
    const readGit = (f) => { try { return readFileSync(path.join(git, f), 'utf8'); } catch { return ''; } };
    const m = /^ref: refs\/remotes\/origin\/(.+)$/m.exec(readGit('refs/remotes/origin/HEAD'));
    if (m) def = m[1].trim();
    for (const l of readGit('packed-refs').split('\n')) {
      const r = / refs\/(?:remotes\/origin|heads)\/(.+)$/.exec(l);
      if (r && r[1] !== 'HEAD') known.add(r[1]);
    }
    const walk = (dir, prefix) => {
      let list;
      try { list = readdirSync(path.join(git, dir), { withFileTypes: true }); } catch { return; }
      for (const e of list) {
        if (e.isDirectory()) walk(`${dir}/${e.name}`, `${prefix}${e.name}/`);
        else if (e.name !== 'HEAD') known.add(prefix + e.name);
      }
    };
    walk('refs/remotes/origin', '');
    walk('refs/heads', '');
    this.br = { default: def, known: [...known] };
    return this.br;
  }
}

/** Line of each key inside the top-level "scripts" object. */
export function scriptLines(text) {
  const out = new Map();
  let line = 1;
  let i = 0;
  const path_ = [];
  let key = null;
  let expectKey = false;
  const str = () => {
    const from = i++;
    while (i < text.length && text[i] !== '"') {
      if (text[i] === '\\') i++;
      i++;
    }
    i++;
    try { return JSON.parse(text.slice(from, i)); } catch { return ''; }
  };
  while (i < text.length) {
    const c = text[i];
    if (c === '\n') { line++; i++; }
    else if (c === '"') {
      const s = str();
      if (expectKey) {
        key = s;
        expectKey = false;
        if (path_.length === 1 && path_[0] === undefined) { /* top-level key */ }
        if (path_.length === 2 && path_[1] === 'scripts') out.set(s, line);
      }
    } else if (c === '{') { path_.push(path_.length ? key : undefined); expectKey = true; i++; }
    else if (c === '[') { path_.push('[]'); expectKey = false; i++; }
    else if (c === '}' || c === ']') { path_.pop(); expectKey = false; i++; }
    else if (c === ',') { expectKey = path_.at(-1) !== '[]'; i++; }
    else i++;
  }
  return out;
}
