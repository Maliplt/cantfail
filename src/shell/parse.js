// A small parser for the part of POSIX shell / bash that decides exit codes:
// lists, && || ! | &, groups, subshells, if/while/until/for/case, functions,
// quotes, substitutions, redirections and heredocs.
// It never runs anything. Text it does not understand throws ShellSyntaxError,
// and callers then stay silent about that script.

export class ShellSyntaxError extends Error {
  constructor(message, line) {
    super(message);
    this.name = 'ShellSyntaxError';
    this.line = line;
  }
}

/**
 * @typedef {object} Word
 * @property {string} raw   source text
 * @property {string} text  text with quotes removed; expansions stay as written
 * @property {boolean} dyn  contains an expansion we cannot resolve
 * @property {boolean} quoted some part was quoted
 * @property {number} line  1-based line in the script
 */

const RESERVED_END = new Set(['then', 'elif', 'else', 'fi', 'do', 'done', 'esac', '}']);
const META = new Set([' ', '\t', '\n', ';', '&', '|', '<', '>', '(', ')']);

class Parser {
  constructor(src) {
    this.s = src.replace(/\r\n?/g, '\n');
    this.i = 0;
    this.line = 1;
    this.heredocs = [];
    this.depth = 0;
  }

  err(msg) {
    throw new ShellSyntaxError(msg, this.line);
  }

  // --- characters -------------------------------------------------------
  adv(n = 1) {
    while (n-- > 0) {
      if (this.s[this.i] === '\n') this.line++;
      this.i++;
    }
  }

  skipBlank() {
    for (;;) {
      const c = this.s[this.i];
      if (c === ' ' || c === '\t') this.i++;
      else if (c === '\\' && this.s[this.i + 1] === '\n') this.adv(2);
      else if (c === '#') {
        while (this.i < this.s.length && this.s[this.i] !== '\n') this.i++;
        return;
      } else return;
    }
  }

  /** Consumes one newline, including the bodies of pending heredocs. */
  newline() {
    this.adv(1);
    while (this.heredocs.length) {
      const h = this.heredocs.shift();
      for (;;) {
        if (this.i >= this.s.length) break;
        let end = this.s.indexOf('\n', this.i);
        if (end < 0) end = this.s.length;
        let text = this.s.slice(this.i, end);
        this.adv(Math.min(end + 1, this.s.length) - this.i);
        if (h.strip) text = text.replace(/^\t+/, '');
        if (text === h.end) break;
      }
    }
  }

  skipNewlines() {
    for (;;) {
      this.skipBlank();
      if (this.s[this.i] === '\n') this.newline();
      else return;
    }
  }

  at(str) {
    return this.s.startsWith(str, this.i);
  }

  // --- words ------------------------------------------------------------
  /** Moves past a balanced `(...)`; `this.i` is just after the opening one. */
  skipParens() {
    let depth = 1;
    let wordStart = true;
    while (this.i < this.s.length) {
      const c = this.s[this.i];
      if (c === '\\') { this.adv(2); wordStart = false; continue; }
      if (c === "'") { this.single(); wordStart = false; continue; }
      if (c === '"') { this.double(); wordStart = false; continue; }
      if (c === '#' && wordStart) {
        while (this.i < this.s.length && this.s[this.i] !== '\n') this.i++;
        continue;
      }
      if (c === '(') depth++;
      if (c === ')') {
        depth--;
        if (depth === 0) { this.adv(); return; }
      }
      wordStart = META.has(c);
      this.adv();
    }
    this.err('unclosed (');
  }

  single() {
    this.adv();
    const start = this.i;
    while (this.i < this.s.length && this.s[this.i] !== "'") this.adv();
    if (this.i >= this.s.length) this.err("unclosed '");
    const text = this.s.slice(start, this.i);
    this.adv();
    return text;
  }

  double() {
    this.adv();
    let text = '';
    let dyn = false;
    while (this.i < this.s.length && this.s[this.i] !== '"') {
      const c = this.s[this.i];
      if (c === '\\') {
        const n = this.s[this.i + 1];
        if (n === '\n') { this.adv(2); continue; }
        text += '$`"\\'.includes(n) ? n : '\\' + (n ?? '');
        this.adv(2);
      } else if (c === '$' || c === '`') {
        const e = this.expansion();
        text += e.text;
        dyn ||= e.dyn;
      } else {
        text += c;
        this.adv();
      }
    }
    if (this.i >= this.s.length) this.err('unclosed "');
    this.adv();
    return { text, dyn };
  }

  /** At `$` or a backtick. */
  expansion() {
    const start = this.i;
    if (this.s[this.i] === '`') {
      this.adv();
      while (this.i < this.s.length && this.s[this.i] !== '`') this.adv(this.s[this.i] === '\\' ? 2 : 1);
      if (this.i >= this.s.length) this.err('unclosed `');
      this.adv();
      return { text: this.s.slice(start, this.i), dyn: true };
    }
    if (this.at('${{')) {
      const end = this.s.indexOf('}}', this.i);
      if (end < 0) this.err('unclosed ${{');
      this.adv(end + 2 - this.i);
      return { text: this.s.slice(start, this.i), dyn: true };
    }
    if (this.at('$((')) {
      this.adv(3);
      this.skipParens();
      if (this.s[this.i] === ')') this.adv();
      return { text: this.s.slice(start, this.i), dyn: true };
    }
    if (this.at('$(')) {
      this.adv(2);
      this.skipParens();
      return { text: this.s.slice(start, this.i), dyn: true };
    }
    if (this.at('${')) {
      this.adv(2);
      let depth = 1;
      while (this.i < this.s.length && depth) {
        const c = this.s[this.i];
        if (c === '\\') { this.adv(2); continue; }
        if (c === "'" && this.s.indexOf("'", this.i + 1) > 0) { this.adv(); continue; }
        if (c === '`') { this.expansion(); continue; }
        if (c === '$' && (this.s[this.i + 1] === '(' || this.s[this.i + 1] === '{')) { this.expansion(); continue; }
        if (c === '{') depth++;
        if (c === '}') depth--;
        this.adv();
      }
      if (depth) this.err('unclosed ${');
      return { text: this.s.slice(start, this.i), dyn: true };
    }
    this.adv();
    const m = /^(?:[A-Za-z_][A-Za-z0-9_]*|[0-9@*#?$!-])/.exec(this.s.slice(this.i, this.i + 200));
    if (m) {
      this.adv(m[0].length);
      return { text: this.s.slice(start, this.i), dyn: true };
    }
    return { text: '$', dyn: false };
  }

  /** @returns {Word|null} */
  word() {
    this.skipBlank();
    const start = this.i;
    const line = this.line;
    let text = '';
    let dyn = false;
    let quoted = false;
    while (this.i < this.s.length) {
      const c = this.s[this.i];
      if (c === '\\') {
        if (this.s[this.i + 1] === '\n') { this.adv(2); continue; }
        text += this.s[this.i + 1] ?? '\\';
        quoted = true;
        this.adv(2);
      } else if (c === "'") {
        text += this.single();
        quoted = true;
      } else if (c === '"') {
        const d = this.double();
        text += d.text;
        dyn ||= d.dyn;
        quoted = true;
      } else if (c === '$' && this.s[this.i + 1] === "'") {
        this.adv();
        this.adv();
        while (this.i < this.s.length && this.s[this.i] !== "'") {
          text += this.s[this.i];
          this.adv(this.s[this.i] === '\\' ? 2 : 1);
        }
        this.adv();
        quoted = true;
      } else if (c === '$' || c === '`') {
        const e = this.expansion();
        text += e.text;
        dyn ||= e.dyn;
      } else if ((c === '<' || c === '>') && this.s[this.i + 1] === '(') {
        // process substitution
        const s = this.i;
        this.adv(2);
        this.skipParens();
        text += this.s.slice(s, this.i);
        dyn = true;
      } else if (c === '(' && /^[A-Za-z_][A-Za-z0-9_]*\+?=$/.test(text)) {
        // array assignment: a=(x y)
        const s = this.i;
        this.adv();
        this.skipParens();
        text += this.s.slice(s, this.i);
        dyn = true;
      } else if (c === '(' && /[?*+@!]$/.test(text) && !quoted) {
        // extglob
        const s = this.i;
        this.adv();
        this.skipParens();
        text += this.s.slice(s, this.i);
      } else if (META.has(c)) break;
      else {
        text += c;
        this.adv();
      }
    }
    if (this.i === start) return null;
    return { raw: this.s.slice(start, this.i), text, dyn, quoted, line };
  }

  /** Looks at the next unquoted word without consuming it. */
  peekWord() {
    this.skipBlank();
    const m = /^[^\s;&|<>()'"\\$`]+/.exec(this.s.slice(this.i, this.i + 80));
    if (!m) return '';
    const next = this.s[this.i + m[0].length];
    if (next !== undefined && !META.has(next)) return '';
    return m[0];
  }

  expectWord(w) {
    this.skipNewlines();
    if (this.peekWord() !== w) this.err(`expected "${w}"`);
    this.adv(w.length);
  }

  // --- grammar ----------------------------------------------------------
  program() {
    const list = this.list(() => this.i >= this.s.length);
    if (this.i < this.s.length) this.err(`unexpected "${this.s[this.i]}"`);
    return list;
  }

  list(stop) {
    if (++this.depth > 200) this.err('nested too deep');
    const node = { t: 'list', items: [], line: this.line };
    for (;;) {
      this.skipNewlines();
      if (this.i >= this.s.length || stop()) break;
      const body = this.andOr();
      this.skipBlank();
      let op = '\n';
      if (this.at(';;') || this.at(';&')) {
        node.items.push({ node: body, op: ';' });
        break;
      }
      if (this.s[this.i] === ';') { op = ';'; this.adv(); }
      else if (this.s[this.i] === '&') { op = '&'; this.adv(); }
      else if (this.s[this.i] === '\n' || this.i >= this.s.length) op = '\n';
      else if (!stop()) this.err(`unexpected "${this.s[this.i]}"`);
      node.items.push({ node: body, op });
    }
    this.depth--;
    return node;
  }

  andOr() {
    let left = this.pipeline();
    for (;;) {
      this.skipBlank();
      const line = this.line;
      let t;
      if (this.at('&&')) t = 'and';
      else if (this.at('||')) t = 'or';
      else return left;
      this.adv(2);
      this.skipNewlines();
      const right = this.pipeline();
      left = { t, l: left, r: right, line };
    }
  }

  pipeline() {
    this.skipBlank();
    let neg = false;
    const line = this.line;
    while (this.peekWord() === '!') {
      neg = !neg;
      this.adv(1);
      this.skipBlank();
    }
    const cmds = [this.command()];
    for (;;) {
      this.skipBlank();
      if (this.s[this.i] !== '|' || this.at('||')) break;
      const both = this.at('|&');
      this.adv(both ? 2 : 1);
      this.skipNewlines();
      cmds.push(this.command());
    }
    let node = cmds.length === 1 ? cmds[0] : { t: 'pipe', cmds, line };
    if (neg) node = { t: 'not', body: node, line };
    return node;
  }

  command() {
    this.skipBlank();
    const line = this.line;
    const start = this.i;
    let node;
    if (this.at('((')) {
      this.adv(2);
      const from = this.i;
      this.skipParens();
      const text = this.s.slice(from, this.i - 1);
      if (this.s[this.i] === ')') this.adv();
      node = { t: 'test', text, line };
    } else if (this.s[this.i] === '(') {
      this.adv();
      const body = this.list(() => this.s[this.i] === ')');
      if (this.s[this.i] !== ')') this.err('unclosed (');
      this.adv();
      node = { t: 'sub', body, line };
    } else {
      const kw = this.peekWord();
      switch (kw) {
        case '{': {
          this.adv();
          const body = this.list(() => this.peekWord() === '}');
          this.expectWord('}');
          node = { t: 'group', body, line };
          break;
        }
        case 'if': {
          this.adv(2);
          const clauses = [];
          let otherwise = null;
          for (;;) {
            const cond = this.list(() => this.peekWord() === 'then');
            this.expectWord('then');
            const body = this.list(() => ['elif', 'else', 'fi'].includes(this.peekWord()));
            clauses.push({ cond, body });
            const w = this.peekWord();
            if (w === 'elif') { this.adv(4); continue; }
            if (w === 'else') {
              this.adv(4);
              otherwise = this.list(() => this.peekWord() === 'fi');
            }
            this.expectWord('fi');
            break;
          }
          node = { t: 'if', clauses, otherwise, line };
          break;
        }
        case 'while':
        case 'until': {
          this.adv(5);
          const cond = this.list(() => this.peekWord() === 'do');
          this.expectWord('do');
          const body = this.list(() => this.peekWord() === 'done');
          this.expectWord('done');
          node = { t: 'while', until: kw === 'until', cond, body, line };
          break;
        }
        case 'for':
        case 'select': {
          this.adv(kw.length);
          this.skipBlank();
          const words = [];
          let name = '';
          if (this.at('((')) {
            this.adv(2);
            this.skipParens();
            if (this.s[this.i] === ')') this.adv();
          } else {
            name = this.word()?.text ?? '';
            this.skipNewlines();
            if (this.peekWord() === 'in') {
              this.adv(2);
              for (let w = this.word(); w; w = this.word()) words.push(w);
            }
          }
          this.skipBlank();
          if (this.s[this.i] === ';') this.adv();
          this.skipNewlines();
          let body;
          if (this.peekWord() === '{') {
            this.adv();
            body = this.list(() => this.peekWord() === '}');
            this.expectWord('}');
          } else {
            this.expectWord('do');
            body = this.list(() => this.peekWord() === 'done');
            this.expectWord('done');
          }
          node = { t: 'for', name, words, body, line };
          break;
        }
        case 'case': {
          this.adv(4);
          const word = this.word();
          this.expectWord('in');
          const items = [];
          for (;;) {
            this.skipNewlines();
            if (this.peekWord() === 'esac') break;
            if (this.i >= this.s.length) this.err('unclosed case');
            if (this.s[this.i] === '(') this.adv();
            let pattern = '';
            for (;;) {
              const w = this.word();
              pattern += w ? w.text : '';
              this.skipBlank();
              if (this.s[this.i] === '|') { pattern += '|'; this.adv(); }
              else if (this.s[this.i] === ')') { this.adv(); break; }
              else if (!w) this.err('bad case pattern');
            }
            const body = this.list(() => this.at(';;') || this.at(';&') || this.peekWord() === 'esac');
            items.push({ pattern, body });
            this.skipBlank();
            if (this.at(';;&')) this.adv(3);
            else if (this.at(';;') || this.at(';&')) this.adv(2);
          }
          this.expectWord('esac');
          node = { t: 'case', word, items, line };
          break;
        }
        case 'function': {
          this.adv(8);
          const name = this.word()?.text ?? '';
          this.skipBlank();
          if (this.at('()')) this.adv(2);
          this.skipNewlines();
          node = { t: 'func', name, body: this.command(), line };
          return node;
        }
        case '[[': {
          this.adv(2);
          const from = this.i;
          const end = /\s\]\](?=[\s;&|)]|$)/g;
          end.lastIndex = this.i;
          const m = end.exec(this.s);
          if (!m) this.err('unclosed [[');
          this.adv(m.index + m[0].length - this.i);
          node = { t: 'test', text: this.s.slice(from, m.index), line };
          break;
        }
        default:
          if (RESERVED_END.has(kw)) this.err(`unexpected "${kw}"`);
          node = this.simple();
      }
    }
    if (node.t === 'func') return node;
    if (node.t !== 'cmd') {
      node.redirs = [];
      for (let r = this.redirection(); r; r = this.redirection()) node.redirs.push(r);
    }
    node.start = start;
    node.end = this.i;
    return node;
  }

  redirection() {
    this.skipBlank();
    const m = /^(?:\d+|\{[A-Za-z_]\w*\})?(<<<|<<-|<<|<>|>>|>\||>&|<&|&>>|&>|>|<)/.exec(this.s.slice(this.i, this.i + 40));
    if (!m) return null;
    if ((m[1] === '<' || m[1] === '>') && this.s[this.i + m[0].length] === '(') return null;
    this.adv(m[0].length);
    const target = this.word();
    if (!target) this.err('redirection without a target');
    if (m[1] === '<<' || m[1] === '<<-') this.heredocs.push({ end: target.text, strip: m[1] === '<<-' });
    return { op: m[1], target };
  }

  simple() {
    const node = { t: 'cmd', assigns: [], words: [], redirs: [], line: this.line };
    for (;;) {
      const r = this.redirection();
      if (r) { node.redirs.push(r); continue; }
      const w = this.word();
      if (!w) break;
      const a = !node.words.length && /^([A-Za-z_][A-Za-z0-9_]*)(?:\[[^\]]*\])?\+?=/.exec(w.raw);
      if (a) {
        node.assigns.push({ name: a[1], value: w.text.slice(w.text.indexOf('=') + 1), dyn: w.dyn });
        continue;
      }
      if (!node.words.length) {
        node.line = w.line;
        this.skipBlank();
        if (/^\(\s*\)/.test(this.s.slice(this.i, this.i + 10)) && !w.quoted) {
          this.adv(this.s.indexOf(')', this.i) + 1 - this.i);
          this.skipNewlines();
          return { t: 'func', name: w.text, body: this.command(), line: node.line };
        }
      }
      node.words.push(w);
    }
    if (!node.words.length && !node.assigns.length && !node.redirs.length) {
      this.err(this.i < this.s.length ? `unexpected "${this.s[this.i]}"` : 'unexpected end');
    }
    return node;
  }
}

function link(node, parent) {
  if (!node) return;
  node.parent = parent;
  for (const c of children(node)) link(c, node);
}

/** Direct child nodes in source order. */
export function children(node) {
  switch (node.t) {
    case 'list': return node.items.map((x) => x.node);
    case 'and':
    case 'or': return [node.l, node.r];
    case 'pipe': return node.cmds;
    case 'not':
    case 'sub':
    case 'group':
    case 'func': return [node.body];
    case 'if': return [...node.clauses.flatMap((c) => [c.cond, c.body]), ...(node.otherwise ? [node.otherwise] : [])];
    case 'while': return [node.cond, node.body];
    case 'for': return [node.body];
    case 'case': return node.items.map((x) => x.body);
    default: return [];
  }
}

/** Every simple command, in source order. */
export function* commands(node) {
  if (node.t === 'cmd') yield node;
  for (const c of children(node)) yield* commands(c);
}

/** @param {string} src */
export function parseShell(src) {
  const p = new Parser(src);
  const ast = p.program();
  ast.src = p.s;
  link(ast, null);
  return ast;
}
