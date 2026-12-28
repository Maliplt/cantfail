// GitHub expressions, only as far as "is this condition a constant?".

const TOKEN = /\s*(?:('(?:[^']|'')*')|(0x[0-9a-fA-F]+|-?\d+(?:\.\d+)?(?:e[-+]?\d+)?)|([A-Za-z_][\w-]*)|(&&|\|\||==|!=|<=|>=|[<>!()[\].,*]))/gy;

const UNKNOWN = Symbol('unknown');

function tokenize(src) {
  const out = [];
  TOKEN.lastIndex = 0;
  let at = 0;
  while (at < src.length) {
    if (!src.slice(at).trim()) break;
    TOKEN.lastIndex = at;
    const m = TOKEN.exec(src);
    if (!m) throw new Error('bad expression');
    at = TOKEN.lastIndex;
    if (m[1] !== undefined) out.push({ t: 'lit', v: m[1].slice(1, -1).replace(/''/g, "'") });
    else if (m[2] !== undefined) out.push({ t: 'lit', v: Number(m[2]) });
    else if (m[3] !== undefined) {
      const w = m[3];
      if (w === 'true' || w === 'false') out.push({ t: 'lit', v: w === 'true' });
      else if (w === 'null') out.push({ t: 'lit', v: null });
      else out.push({ t: 'name', v: w });
    } else out.push({ t: 'op', v: m[4] });
  }
  return out;
}

const truthy = (v) => !(v === false || v === 0 || v === '' || v === null);

/**
 * Evaluates what is constant. Unknown parts stay unknown, but
 * `false && x` is still false and `true || x` is still true.
 * @returns {{constant: boolean, value?: unknown}}
 */
export function evaluate(src) {
  const toks = tokenize(src);
  let i = 0;
  const peek = (v) => toks[i]?.t === 'op' && toks[i].v === v;
  const eat = (v) => { if (!peek(v)) throw new Error(`expected ${v}`); i++; };

  function or() {
    let l = and();
    while (peek('||')) {
      i++;
      const r = and();
      if (l !== UNKNOWN) l = truthy(l) ? l : r;
      else if (r !== UNKNOWN && truthy(r)) l = true;
    }
    return l;
  }
  function and() {
    let l = cmp();
    while (peek('&&')) {
      i++;
      const r = cmp();
      if (l !== UNKNOWN) l = truthy(l) ? r : l;
      else if (r !== UNKNOWN && !truthy(r)) l = false;
    }
    return l;
  }
  function cmp() {
    let l = unary();
    while (toks[i]?.t === 'op' && ['==', '!=', '<', '>', '<=', '>='].includes(toks[i].v)) {
      const op = toks[i++].v;
      const r = unary();
      if (l === UNKNOWN || r === UNKNOWN) { l = UNKNOWN; continue; }
      if (typeof l !== typeof r) { l = UNKNOWN; continue; }
      const a = typeof l === 'string' ? l.toLowerCase() : l;
      const b = typeof r === 'string' ? r.toLowerCase() : r;
      l = op === '==' ? a === b : op === '!=' ? a !== b : op === '<' ? a < b : op === '>' ? a > b : op === '<=' ? a <= b : a >= b;
    }
    return l;
  }
  function unary() {
    if (peek('!')) {
      i++;
      const v = unary();
      return v === UNKNOWN ? UNKNOWN : !truthy(v);
    }
    return primary();
  }
  function primary() {
    const t = toks[i++];
    if (!t) throw new Error('unexpected end');
    if (t.t === 'lit') return t.v;
    if (t.t === 'op' && t.v === '(') {
      const v = or();
      eat(')');
      return v;
    }
    if (t.t !== 'name') throw new Error('unexpected token');
    let v = UNKNOWN;
    if (peek('(')) {
      i++;
      while (!peek(')')) {
        or();
        if (!peek(',')) break;
        i++;
      }
      eat(')');
    }
    for (;;) {
      if (peek('.')) { i += 2; continue; }
      if (peek('[')) {
        i++;
        if (peek('*')) i++;
        else or();
        eat(']');
        continue;
      }
      break;
    }
    return v;
  }
  const v = or();
  if (i < toks.length) throw new Error('trailing tokens');
  return v === UNKNOWN ? { constant: false } : { constant: true, value: v };
}

/**
 * Reads an `if:` the way GitHub does.
 * With text outside `${{ }}` the result is a non-empty string, which is true.
 * @param {string} raw
 * @returns {{kind: 'true'|'false'|'dynamic'|'text', expr: string}}
 */
export function readCondition(raw) {
  const src = String(raw);
  if (!src.trim()) return { kind: 'dynamic', expr: 'success()' };
  let expr = src;
  if (src.includes('${{')) {
    const m = /^\$\{\{((?:'[^']*'|(?!\}\})[^'])*)\}\}$/s.exec(src);
    if (!m) return { kind: 'text', expr: src };
    expr = m[1];
  }
  try {
    const v = evaluate(expr);
    if (!v.constant) return { kind: 'dynamic', expr };
    return { kind: truthy(v.value) ? 'true' : 'false', expr };
  } catch {
    return { kind: 'dynamic', expr };
  }
}
