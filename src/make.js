// Just enough Makefile: targets, prerequisites, recipe lines, simple variables.

const RULE = /^([^\s#:=][^:=#]*?)\s*(?:&:|::?)(?!=)\s*([^=].*|)$/;

/**
 * @typedef {object} Recipe
 * @property {string} text   shell text with make variables filled in
 * @property {number} line
 * @property {boolean} ignore starts with "-"
 */

/** @param {string} text */
export function parseMakefile(text) {
  const raw = text.split('\n');
  const vars = new Map([['MAKE', 'make'], ['SHELL', '/bin/sh'], ['.SHELLFLAGS', '-c']]);
  const targets = new Map();
  let first = null;
  let current = [];
  let oneshell = false;
  let ignoreAll = false;
  let define = false;

  for (let i = 0; i < raw.length; i++) {
    const line = i + 1;
    let l = raw[i];
    if (l.startsWith('\t')) {
      while (/\\$/.test(l) && i + 1 < raw.length) l += `\n${raw[++i].replace(/^\t/, '')}`;
      for (const t of current) t.recipes.push({ raw: l.slice(1), line });
      continue;
    }
    while (/\\$/.test(l) && i + 1 < raw.length) l = `${l.slice(0, -1)} ${raw[++i].trim()}`;
    const s = l.trim();
    if (define) { if (/^endef\b/.test(s)) define = false; continue; }
    if (!s || s.startsWith('#') || s.length > 20000) continue; // the patterns below are slow on such lines
    if (/^define\b/.test(s)) { define = true; continue; }
    if (/^(ifeq|ifneq|ifdef|ifndef|else|endif|include|-include|sinclude|vpath)\b/.test(s)) continue;
    const v = /^(?:export\s+|override\s+)*([\w.-]+)\s*(\?=|:=|::=|\+=|!=|=)\s*(.*)$/.exec(s);
    if (v) {
      const value = v[2] === '!=' ? null : v[3].replace(/\s+#.*$/, '');
      if (v[2] === '+=') vars.set(v[1], vars.get(v[1]) == null ? value : `${vars.get(v[1])} ${value}`);
      else if (v[2] !== '?=' || !vars.has(v[1])) vars.set(v[1], value);
      current = [];
      continue;
    }
    const r = RULE.exec(s);
    if (r) {
      const names = r[1].split(/\s+/);
      let deps = r[2];
      let inline = null;
      const semi = deps.indexOf(';');
      if (semi >= 0) { inline = deps.slice(semi + 1).trim(); deps = deps.slice(0, semi); }
      deps = deps.replace(/#.*$/, '');
      if (names[0] === '.ONESHELL') { oneshell = true; continue; }
      if (names[0] === '.IGNORE') { ignoreAll = true; continue; }
      if (/^[\w.%$()/-]+\s*:?=/.test(deps)) continue; // target-specific variable
      current = [];
      for (const n of names) {
        if (n.startsWith('.') && /^\.[A-Z]/.test(n)) continue;
        if (!targets.has(n)) targets.set(n, { name: n, line, deps: [], recipes: [] });
        const t = targets.get(n);
        t.deps.push(...deps.replace('|', ' ').split(/\s+/).filter(Boolean));
        if (inline) t.recipes.push({ raw: inline, line });
        current.push(t);
        if (!first && !n.includes('%')) first = n;
      }
      continue;
    }
    current = [];
  }

  const expand = (s, depth = 0) => s.replace(/\$(?:\$|\(([^()]*(?:\([^()]*\)[^()]*)*)\)|\{([^{}]*)\}|(.))/g, (m, a, b, one) => {
    if (m === '$$') return '\u0001';
    const name = a ?? b ?? one;
    if (vars.has(name) && vars.get(name) !== null && depth < 10) return expand(vars.get(name), depth + 1);
    return name && /^[\w.-]+$/.test(name) ? `MAKEVAR_${name.replace(/\W/g, '_')}` : 'MAKEVAR';
  });
  const fill = (s) => expand(s).replace(/\u0001/g, '$');

  const shell = fill(vars.get('SHELL') ?? '/bin/sh').trim();
  const flags = fill(vars.get('.SHELLFLAGS') ?? '-c');
  const both = `${shell} ${flags}`;
  const frame = {
    shell: /bash|zsh/.test(shell) ? 'bash' : 'sh',
    errexit: /(^|\s)-[a-z]*e|errexit/.test(both),
    pipefail: /pipefail/.test(both),
  };
  return {
    first,
    oneshell,
    frame,
    targets,
    /** @returns {Recipe[]} */
    recipes(target) {
      const list = target.recipes.map((r) => {
        const m = /^[\s@+-]*/.exec(r.raw)[0];
        return { text: fill(r.raw.slice(m.length)), line: r.line, ignore: ignoreAll || m.includes('-') };
      });
      if (!oneshell || list.length < 2) return list;
      return [{ text: list.map((x) => x.text).join('\n'), line: list[0].line, ignore: list[0].ignore, joined: true }];
    },
    deps: (target) => fill(target.deps.join(' ')).split(/\s+/).filter(Boolean),
  };
}
