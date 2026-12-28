// "If this one command fails every time it runs, can the script still end red?"
//
// An abstract interpreter over the shell AST. The target command always fails.
// Commands whose outcome we cannot know (tests, greps, commands that read the
// target's saved output) go both ways. Everything else succeeds, because we
// are asking about this command only.
//
// The rules about `set -e` follow bash and dash; test/fuzz.test.js compares
// this file with the real shells on random scripts.

import { children, commands } from './parse.js';

const OK = 0;
const FAIL = 1;
const UNK = 2;

export const TESTISH = new Set(['[', 'test', 'grep', 'egrep', 'fgrep', 'rg', 'diff', 'cmp', 'which', 'type', 'hash', 'pgrep', 'expr', 'let', 'read', 'jq', 'wait', 'eval', 'source', '.', 'cd', 'pushd']);

/** Commands that report, clean up or wait. They do not turn a failure into a failure of their own. */
export const BENIGN = new Set(['echo', 'printf', 'true', ':', 'cat', 'tail', 'head', 'sleep', 'date', 'ls', 'pwd', 'rm', 'mkdir', 'touch', 'kill', 'pkill', 'killall', 'cp', 'mv', 'tee', 'export', 'unset', 'set', 'shift', 'continue', 'env', 'find', 'sed', 'awk', 'clear', 'whoami', 'uname', 'df', 'free', 'ps', 'du', 'write-host', 'write-output', 'dmesg', 'local', 'declare']);

/** Programs that read a pipe and say nothing about what was in it. */
export const SINKS = new Set(['tee', 'cat', 'tail', 'head', 'sed', 'awk', 'gawk', 'sort', 'uniq', 'tr', 'cut', 'column', 'less', 'more', 'ts', 'nl', 'fold', 'fmt', 'wc', 'xcpretty', 'xcbeautify', 'pino-pretty', 'pino-colada', 'bunyan', 'paste', 'rev', 'gzip', 'iconv', 'perl', 'strings', 'base64', 'true', ':', 'cowsay', 'lolcat', 'sponge', 'gsed', 'col', 'expand', 'pygmentize', 'bat', 'dos2unix', 'stdbuf', 'unbuffer', 'jq']);

export function commandName(cmd) {
  let i = 0;
  while (cmd.words[i] && ['command', 'builtin', 'sudo', 'time', 'nohup'].includes(cmd.words[i].text)) i++;
  const w = cmd.words[i];
  if (!w) return '';
  return w.text.replace(/^.*[\\/](?=[^\\/]+$)/, '');
}

const key = (s) => `${s.hit ? 1 : 0}${s.st}${s.soft ? 1 : 0}${s.e ? 1 : 0}${s.pf ? 1 : 0}${s.unk ? 1 : 0}${s.rec ? 1 : 0}`;

function dedupe(states) {
  if (states.length < 2) return states;
  const seen = new Map();
  for (const s of states) if (!seen.has(key(s))) seen.set(key(s), s);
  return [...seen.values()];
}

class Flow {
  constructor(norm = []) {
    this.norm = norm;
    this.exit = [];
    this.brk = [];
    this.cont = [];
    this.ret = [];
  }

  /** Takes everything from `f` except its normal states, which are returned. */
  absorb(f) {
    this.exit.push(...f.exit);
    this.brk.push(...f.brk);
    this.cont.push(...f.cont);
    this.ret.push(...f.ret);
    return f.norm;
  }
}

class Interp {
  constructor(ast, target, opts) {
    this.ast = ast;
    this.target = target;
    this.opts = opts;
    this.funcs = new Map();
    this.hits = [];
    this.steps = 0;
    this.callDepth = 0;
    this.trap = false;
    this.leaked = false;
    this.taint = collectTaint(ast, target);
  }

  tainted(text) {
    for (const v of this.taint.vars) {
      if (new RegExp(`\\$\\{?[!#]?${v}\\b`).test(text)) return true;
    }
    for (const f of this.taint.files) if (text.includes(f)) return true;
    return /\$\?|PIPESTATUS/.test(text);
  }

  /** Does the outcome of this part tell something about the target? */
  dependsOn(node) {
    if (contains(node, this.target)) return true;
    const look = (n) => (n.t === 'test' && this.tainted(n.text)) || (n.t === 'cmd' && this.tainted(n.words.map((w) => w.raw).join(' '))) || children(n).some(look);
    return look(node);
  }

  /** Splits a state on the status of a command that just ran. */
  after(s, st, ctx, flow) {
    const out = [];
    const branch = (status, unk) => {
      const n = { ...s, st: status, soft: false, unk: s.unk || (unk && s.hit) };
      if (status === FAIL && s.e && !ctx.ign) flow.exit.push(n);
      else out.push(n);
    };
    if (st === UNK) {
      branch(OK, true);
      branch(FAIL, true);
    } else branch(st, false);
    return out;
  }

  /** @returns {Flow} */
  run(node, states, ctx) {
    if (++this.steps > 20000) throw new Error('too complex');
    const flow = new Flow();
    flow.norm = this[node.t](node, dedupe(states), ctx, flow);
    flow.norm = dedupe(flow.norm);
    return flow;
  }

  list(node, states, ctx, flow) {
    let cur = states.map((s) => (node.items.length ? s : { ...s, st: OK, soft: false }));
    for (const item of node.items) {
      if (!cur.length) break;
      if (item.op === '&') {
        const next = [];
        for (const s of cur) {
          const ends = this.sub_(item.node, s, ctx);
          for (const r of ends) next.push({ ...s, hit: s.hit || r.hit, st: OK, soft: false });
          // `while sleep 60; do echo alive; done &` never ends, but the script goes on.
          if (!ends.length) next.push({ ...s, hit: s.hit || (contains(item.node, this.target) && this.hits.length > 0), st: OK, soft: false });
        }
        cur = dedupe(next);
      } else cur = flow.absorb(this.run(item.node, cur, ctx));
    }
    return cur;
  }

  and(node, states, ctx, flow) {
    const left = flow.absorb(this.run(node.l, states, { ...ctx, ign: true }));
    const rec = this.dependsOn(node.l);
    const yes = left.filter((s) => s.st === OK).map((s) => ({ ...s, rec: s.rec || (rec && s.hit) }));
    const no = left.filter((s) => s.st !== OK).map((s) => ({ ...s, soft: true }));
    const right = yes.length ? flow.absorb(this.run(node.r, yes, ctx)) : [];
    return [...no, ...right].map((s) => ({ ...s, rec: false }));
  }

  or(node, states, ctx, flow) {
    const left = flow.absorb(this.run(node.l, states, { ...ctx, ign: true }));
    const yes = left.filter((s) => s.st === OK);
    const no = left.filter((s) => s.st !== OK);
    const rec = this.dependsOn(node.l);
    const right = no.length ? flow.absorb(this.run(node.r, no.map((s) => ({ ...s, rec: s.rec || (rec && s.hit) })), ctx)) : [];
    return [...yes, ...right.map((s) => ({ ...s, rec: false }))];
  }

  not(node, states, ctx, flow) {
    const r = flow.absorb(this.run(node.body, states, { ...ctx, ign: true }));
    return r.map((s) => ({ ...s, st: s.st === OK ? FAIL : OK, soft: true }));
  }

  /** Runs in a child shell: flags do not leak out, exit only ends the child. */
  sub_(node, s, ctx) {
    const f = this.run(node, [s], ctx);
    return dedupe([...f.exit, ...f.norm, ...f.ret, ...f.brk, ...f.cont]);
  }

  pipe(node, states, ctx, flow) {
    const out = [];
    for (const s of states) {
      let acc = [{ s, sts: [] }];
      for (const c of node.cmds) {
        const next = [];
        for (const a of acc) {
          for (const r of this.sub_(c, { ...s, hit: a.s.hit, unk: a.s.unk, rec: a.s.rec, piped: c !== node.cmds[0] && contains(node, this.target) }, ctx)) {
            next.push({ s: r, sts: [...a.sts, r.st] });
          }
        }
        const seen = new Map();
        for (const n of next) seen.set(`${key(n.s)}|${n.sts.join('')}`, n);
        acc = [...seen.values()];
      }
      for (const a of acc) {
        const last = a.sts.at(-1);
        const st = s.pf ? (a.sts.findLast((x) => x !== OK) ?? OK) : last;
        out.push(...this.after({ ...s, hit: a.s.hit, unk: a.s.unk }, st, ctx, flow));
      }
    }
    return out;
  }

  sub(node, states, ctx, flow) {
    const out = [];
    for (const s of states) {
      for (const r of this.sub_(node.body, s, ctx)) {
        out.push(...this.after({ ...s, hit: r.hit, unk: r.unk }, r.st, ctx, flow));
      }
    }
    return out;
  }

  group(node, states, ctx, flow) {
    return flow.absorb(this.run(node.body, states, ctx));
  }

  if(node, states, ctx, flow) {
    const out = [];
    let cur = states;
    for (const c of node.clauses) {
      const r = flow.absorb(this.run(c.cond, cur, { ...ctx, ign: true }));
      const rec = this.dependsOn(c.cond);
      const mark = (s) => ({ ...s, rec: s.rec || (rec && s.hit) });
      const yes = r.filter((s) => s.st === OK).map(mark);
      if (yes.length) out.push(...flow.absorb(this.run(c.body, yes, ctx)));
      cur = r.filter((s) => s.st !== OK).map(mark);
    }
    if (node.otherwise) {
      if (cur.length) out.push(...flow.absorb(this.run(node.otherwise, cur, ctx)));
    } else out.push(...cur.map((s) => ({ ...s, st: OK, soft: false })));
    return out.map((s) => ({ ...s, rec: false }));
  }

  loop(states, ctx, flow, step) {
    const done = [];
    let cur = states;
    for (let n = 0; n < 3 && cur.length; n++) {
      const inner = new Flow();
      const { exits, next } = step(cur, inner, n);
      done.push(...exits);
      flow.exit.push(...inner.exit);
      flow.ret.push(...inner.ret);
      done.push(...inner.brk.map((s) => ({ ...s, st: OK, soft: false })));
      cur = dedupe([...next, ...inner.cont.map((s) => ({ ...s, st: OK, soft: false }))]);
    }
    return { done, cur };
  }

  while(node, states, ctx, flow) {
    const { done } = this.loop(states, ctx, flow, (cur, inner, n) => {
      const r = inner.absorb(this.run(node.cond, cur, { ...ctx, ign: true }));
      const go = r.filter((s) => (s.st === OK) !== node.until);
      const exits = r
        .filter((s) => (s.st === OK) === node.until)
        .map((s) => ({ ...s, st: n === 0 ? OK : (s.body ?? OK), soft: true }));
      const next = go.length ? inner.absorb(this.run(node.body, go, ctx)) : [];
      return { exits, next: next.map((s) => ({ ...s, body: s.st })) };
    });
    // `while curl -s localhost; do sleep 1; done` ends some day, `while true` does not.
    if (!done.length && states.length && !contains(node, this.target) && !isEndless(node)) return states.map((s) => ({ ...s, st: OK, soft: false }));
    return done.map((s) => ({ ...s, body: undefined }));
  }

  for(node, states, ctx, flow) {
    const { done, cur } = this.loop(states, ctx, flow, (st, inner) => {
      const next = inner.absorb(this.run(node.body, st, ctx));
      return { exits: next, next };
    });
    const zero = node.words.length && node.words.every((w) => !w.dyn && !/[*?[]/.test(w.text)) ? [] : states.map((s) => ({ ...s, st: OK, soft: false }));
    return [...done, ...cur, ...zero];
  }

  case(node, states, ctx, flow) {
    const out = [];
    const rec = this.tainted(node.word?.raw ?? '');
    const cur = states.map((s) => ({ ...s, unk: s.unk || s.hit, rec: s.rec || (rec && s.hit) }));
    for (const it of node.items) out.push(...flow.absorb(this.run(it.body, cur, ctx)));
    if (!node.items.some((x) => x.pattern === '*')) out.push(...cur.map((s) => ({ ...s, st: OK, soft: false })));
    return out;
  }

  func(node, states) {
    this.funcs.set(node.name, node.body);
    return states.map((s) => ({ ...s, st: OK, soft: false }));
  }

  test(node, states, ctx, flow) {
    if (states.some((s) => s.hit) && this.tainted(node.text)) this.looked = true;
    return states.flatMap((s) => this.after(s, UNK, ctx, flow));
  }

  cmd(node, states, ctx, flow) {
    if (node === this.target) {
      return states.flatMap((s) => {
        this.hits.push({ e: s.e, pf: s.pf, ign: ctx.ign });
        const st = this.opts.targetSucceeds ? OK : FAIL;
        if (node.words[0]?.text === 'exec') {
          flow.exit.push({ ...s, hit: true, st, soft: false });
          return [];
        }
        return this.after({ ...s, hit: true }, st, ctx, flow);
      });
    }
    const words = node.words;
    const name = commandName(node);
    const raw = words.map((w) => w.raw).join(' ');
    if (states.some((s) => s.hit) && node.redirs.some((r) => /GITHUB_(OUTPUT|ENV|STATE)/.test(r.target.raw))) {
      if (this.tainted(raw) || states.some((s) => s.rec)) this.leaked = true;
    }
    // `|| echo failed > result.txt`: a later step may read that file.
    if (states.some((s) => s.hit && s.rec)) {
      for (const r of node.redirs) {
        const base = r.target.text.replace(/^.*[\\/]/, '');
        if (/>/.test(r.op) && base.length > 2 && !/^(null|stderr|stdout|tty|\d+)$/.test(base)) this.taint.files.add(base);
      }
    }
    const all = (st) => states.flatMap((s) => this.after(s, st, ctx, flow));

    if (!words.length) return all(OK);
    const arg = words[1]?.text;
    switch (name) {
      case 'true': case ':': return all(OK);
      case 'false': return all(FAIL);
      case 'exit':
      case 'return': {
        const bucket = name === 'return' && this.callDepth ? flow.ret : flow.exit;
        for (const s of states) {
          if (arg === undefined) bucket.push({ ...s });
          else if (/^\d+$/.test(arg)) bucket.push({ ...s, st: Number(arg) % 256 ? FAIL : OK });
          else {
            bucket.push({ ...s, st: OK, unk: s.unk || s.hit }, { ...s, st: FAIL, unk: s.unk || s.hit });
          }
        }
        return [];
      }
      case 'kill':
        // `npm test || kill $$` ends the script itself, and red.
        if (!/\$\$|\$\{?(?:BASHPID|PPID)/.test(raw)) return all(OK);
        flow.exit.push(...states.map((s) => ({ ...s, st: FAIL })));
        return [];
      case 'break': flow.brk.push(...states.map((s) => ({ ...s, st: OK }))); return [];
      case 'continue': flow.cont.push(...states.map((s) => ({ ...s, st: OK }))); return [];
      case 'set': return this.set(words, states);
      case 'exec': {
        if (words.length === 1) return all(OK);
        flow.exit.push(...states.map((s) => ({ ...s, st: OK })));
        return [];
      }
      case 'source':
      case '.': {
        // The file may switch `set -e` on, or do anything else.
        if (!/activate|\.env\b|nvm\.sh|profile|bashrc|conda\.sh|emsdk_env|cargo\/env|os-release|setvars/.test(raw)) this.sourced = true;
        return all(UNK);
      }
      case 'trap':
        // An ERR trap can do what `set -e` does. An EXIT trap can change the exit code.
        if (/\bERR\b/.test(raw) || /\b(exit|return|fail|die)\b/.test(arg ?? '')) this.trap = true;
        for (const c of commands(this.ast)) {
          for (let n = c; n; n = n.parent) if (n.t === 'func' && n.name === arg && ['exit', 'return'].includes(commandName(c))) this.trap = true;
        }
        return all(OK);
      case 'wait':
        return all(arg === undefined ? OK : UNK);
      default:
    }
    if (this.funcs.has(name) && !name.includes('/')) {
      if (this.callDepth > 6) return all(OK);
      this.callDepth++;
      const f = this.run(this.funcs.get(name), states, ctx);
      this.callDepth--;
      flow.exit.push(...f.exit);
      return [...f.norm, ...f.ret].flatMap((s) => this.after(s, s.st, ctx, flow));
    }
    const suspicious = this.tainted(raw);
    // A command that reads the saved output passes it on: sed ... out.txt > clean.txt
    if (suspicious && states.some((s) => s.hit)) {
      for (const r of node.redirs) {
        const base = r.target.text.replace(/^.*[\\/]/, '');
        if (/>/.test(r.op) && base.length > 2 && !/^(null|stderr|stdout|tty|\d+)$/.test(base)) this.taint.files.add(base);
      }
    }
    if (TESTISH.has(name)) {
      if (suspicious && states.some((s) => s.hit)) this.looked = true;
      return all(UNK);
    }
    return states.flatMap((s) => {
      const unsure = s.hit && ((suspicious && !BENIGN.has(name)) || (s.rec && !BENIGN.has(name)) || (s.piped && !SINKS.has(name)));
      return this.after(s, unsure ? UNK : OK, ctx, flow);
    });
  }

  set(words, states) {
    let e;
    let pf;
    for (let i = 1; i < words.length; i++) {
      const w = words[i].text;
      const m = /^([-+])([A-Za-z]+)$/.exec(w);
      if (!m) break;
      const on = m[1] === '-';
      if (m[2].includes('e')) e = on;
      if (m[2].includes('o')) {
        const opt = words[++i]?.text;
        if (opt === 'errexit') e = on;
        if (opt === 'pipefail') pf = on;
      }
    }
    return states.map((s) => ({ ...s, st: OK, soft: false, e: e ?? s.e, pf: pf ?? s.pf }));
  }
}

/** `while true` and `until false`, without a way out. */
export function isEndless(node) {
  const c = node.cond.items.at(-1)?.node;
  return c?.t === 'cmd' && (node.until ? ['false'] : ['true', ':']).includes(commandName(c));
}

export function contains(node, target) {
  for (let n = target; n; n = n.parent) if (n === node) return true;
  return false;
}

/** Names of variables and files that may carry the target's result further. */
function collectTaint(ast, target) {
  const vars = new Set();
  const files = new Set();
  for (const c of commands(ast)) {
    const inBranch = (() => {
      for (let n = c; n.parent; n = n.parent) {
        if ((n.parent.t === 'or' || n.parent.t === 'and') && n.parent.r === n) return true;
        if (n.parent.t === 'if' || n.parent.t === 'case') return true;
      }
      return false;
    })();
    const assigns = [...c.assigns];
    for (const w of c.words) {
      const m = /^([A-Za-z_]\w*)\+?=(.*)$/s.exec(w.text);
      if (m) assigns.push({ name: m[1], value: m[2] });
    }
    for (const a of assigns) if (inBranch || /\$\?|PIPESTATUS/.test(a.value)) vars.add(a.name);
  }
  let top = target;
  while (top.parent && ['pipe', 'not', 'group', 'sub', 'or', 'and', 'list'].includes(top.parent.t) && !(top.t === 'list' && !top.parent)) {
    if (top.parent.t === 'list' && !['sub', 'group'].includes(top.parent.parent?.t)) break;
    top = top.parent;
  }
  const addFile = (t) => {
    const base = t.replace(/^.*[\\/]/, '');
    if (base.length > 2 && !/^(null|stdout|stderr|tty|\d+)$/.test(base)) files.add(base);
  };
  const grab = (n) => {
    for (const r of n.redirs ?? []) if (/>/.test(r.op)) addFile(r.target.text);
  };
  for (let n = target; n; n = n.parent) { grab(n); if (n === top) break; }
  for (const c of commands(top)) {
    grab(c);
    if (commandName(c) === 'tee') for (const w of c.words.slice(1)) if (!w.text.startsWith('-')) addFile(w.text);
  }
  const words = target.words.map((w) => w.text);
  words.forEach((w, i) => {
    if (/^(-o|--output|--output-file|--junitxml|--junit-xml|--outputFile|--report-file|--resultsFile|--json-report-file)$/.test(w) && words[i + 1]) addFile(words[i + 1]);
    const m = /^--[\w-]*(?:output|report|xml|file|log)[\w-]*=(.+)$/i.exec(w);
    if (m) addFile(m[1]);
  });
  return { vars, files };
}

/**
 * @param {object} ast  from parseShell
 * @param {object} target a `cmd` node of that AST
 * @param {{errexit?: boolean, pipefail?: boolean}} flags how the shell is started
 * @returns {{verdict: 'can'|'maybe'|'never'|'unreached', rule?: string, detail?: object, files: Set<string>}}
 */
export function judge(ast, target, flags = {}) {
  const it = new Interp(ast, target, flags);
  const start = { hit: false, st: OK, soft: false, e: !!flags.errexit, pf: !!flags.pipefail, unk: false, rec: false };
  let f;
  try {
    f = it.run(ast, [start], { ign: false });
  } catch {
    return { verdict: 'can', files: it.taint.files };
  }
  const ends = [...f.exit, ...f.norm, ...f.ret, ...f.brk, ...f.cont].filter((s) => s.hit);
  const files = it.taint.files;
  if (!it.hits.length) return { verdict: 'unreached', files };
  if (!ends.length) return { verdict: 'can', files };
  const red = ends.filter((s) => s.st !== OK);
  if (red.some((s) => !s.unk)) return { verdict: 'can', files };
  if (red.length || it.trap || it.leaked) return { verdict: 'maybe', files };
  const why = explain(ast, target, it.hits[0]);
  // `! cmd` or `if cmd; then exit 1` wants cmd to fail. Ask the opposite question too.
  if (!flags.targetSucceeds && ['negated', 'condition-ignored', 'retry-loop'].includes(why.rule)) {
    if (judge(ast, target, { ...flags, targetSucceeds: true }).verdict !== 'never') return { verdict: 'can', files };
  }
  if (it.sourced && ['no-errexit', 'forced-exit-0', 'and-list-ignored', 'pipe-swallow'].includes(why.rule)) return { verdict: 'maybe', files };
  return { verdict: 'never', files, looked: !!it.looked, guarded: isGuarded(ast, target), ...why };
}

/** Does the command only run in one branch of an `if` or `case`, directly or through a function? */
function isGuarded(ast, target, depth = 0) {
  for (let n = target; n.parent; n = n.parent) {
    const p = n.parent;
    if (p.t === 'case' || (p.t === 'if' && !p.clauses.some((c) => c.cond === n))) return true;
    if (p.t === 'func' && depth < 5) {
      const calls = [...commands(ast)].filter((c) => commandName(c) === p.name);
      return calls.length > 0 && calls.every((c) => isGuarded(ast, c, depth + 1));
    }
  }
  return false;
}

/** Finds the construct that drops the status, walking outwards from the target. */
function explain(ast, target, hit) {
  let andNode = null;
  let inLoop = false;
  for (let n = target; n; n = n.parent) if (n.parent && (n.parent.t === 'for' || n.parent.t === 'while')) inLoop = true;
  let jumps = 0;
  for (let n = target; n.parent; n = n.parent) {
    // Out of a function: go on where it is called.
    if (n.parent.t === 'func' && jumps++ < 6) {
      const call = [...commands(ast)].find((c) => commandName(c) === n.parent.name);
      if (!call) break;
      n = call;
      if (!n.parent) break;
    }
    const p = n.parent;
    // Inside `f || x` or `if f`, set -e is off for the whole of f.
    if (p.t === 'list' && hit.ign && p.parent && p.items.at(-1).node !== n && p.items.find((x) => x.node === n).op !== '&') {
      const last = p.items.at(-1).node;
      return { rule: 'no-errexit', detail: { node: target, ignored: true, last } };
    }
    if (p.t === 'pipe' && p.cmds.at(-1) !== n && !hit.pf) {
      const last = p.cmds.at(-1);
      return { rule: 'pipe-swallow', detail: { node: p, sink: last.t === 'cmd' ? commandName(last) : '{...}' } };
    }
    if (p.t === 'not') {
      if (p.parent?.t === 'list' && p.parent.parent?.t === 'if' && p.parent.parent.clauses.some((c) => c.cond === p.parent)) continue;
      return { rule: 'negated', detail: { node: p } };
    }
    if (p.t === 'or' && p.l === n) {
      const breaks = [...commands(p.l)].some((c) => ['break', 'exit', 'return'].includes(commandName(c)));
      if (inLoop && breaks) return { rule: 'retry-loop', detail: { node: p } };
      return { rule: 'or-true', detail: { node: p, rhs: p.r } };
    }
    if (p.t === 'and' && p.l === n) {
      andNode ??= p;
      if (inLoop && ['break', 'exit', 'return'].includes(p.r.t === 'cmd' ? commandName(p.r) : '')) return { rule: 'retry-loop', detail: { node: p } };
    }
    if (p.t === 'if' && p.clauses.some((c) => c.cond === n)) {
      const breaks = p.clauses.some((c) => [...commands(c.body)].some((x) => ['break', 'exit', 'return'].includes(commandName(x))));
      return { rule: inLoop && breaks ? 'retry-loop' : 'condition-ignored', detail: { node: p } };
    }
    if (p.t === 'while' && p.cond === n) return { rule: 'retry-loop', detail: { node: p } };
    if (p.t === 'list' && p.items.find((x) => x.node === n)?.op === '&') return { rule: 'background', detail: { node: n } };
  }
  if (andNode && hit.e) return { rule: 'and-list-ignored', detail: { node: andNode } };
  const lastItem = ast.items.at(-1)?.node;
  let last = lastItem;
  while (last && (last.t === 'and' || last.t === 'or')) last = last.r;
  if (last?.t === 'cmd' && commandName(last) === 'exit' && last.words[1]?.text === '0') {
    return { rule: 'forced-exit-0', detail: { node: last } };
  }
  return { rule: 'no-errexit', detail: { node: target } };
}
