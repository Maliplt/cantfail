// PowerShell steps on Windows runners. Only straight-line scripts are judged;
// anything with control flow or $LASTEXITCODE is left alone.

import { analyzeScript } from './analyze.js';

const HANDLED = /\.ps1\b|\$LASTEXITCODE|\$\?|\bthrow\b|\bexit\b|\btry\b|\btrap\b|PSNativeCommandUseErrorActionPreference|&&|\|\|/i;
const ALIASES = new Set(['cd', 'echo', 'rm', 'cp', 'mv', 'ls', 'dir', 'mkdir', 'md', 'cat', 'type', 'del', 'copy', 'move', 'pwd', 'set', 'sleep', 'write', 'ni', 'ri', 'iwr', 'irm', 'iex', 'if', 'foreach', 'for', 'while', 'function', 'return', 'param', 'pushd', 'popd']);

/** @returns {import('./analyze.js').Leaf[]} */
export function analyzePowerShell(repo, o) {
  const plain = o.text.replace(/\$\{\{.*?\}\}/gs, 'EXPR');
  const lines = [];
  const src = plain.replace(/\r/g, '').split('\n');
  for (let i = 0; i < src.length; i++) {
    let t = src[i];
    const line = i + 1;
    while (/`\s*$/.test(t) && i + 1 < src.length) t = t.replace(/`\s*$/, ' ') + src[++i];
    t = t.replace(/(^|\s)#.*$/, '').trim();
    if (t) lines.push({ text: t, line });
  }
  const simple = !HANDLED.test(plain) && !/[{};]/.test(plain);
  const native = (t) => {
    const w = t.replace(/^&\s*/, '').split(/\s+/)[0].replace(/["']/g, '');
    if (/^[$@(\[]/.test(w)) return false;
    if (/^[A-Za-z]+-[A-Za-z]+$/.test(w) && /^(get|set|new|remove|write|invoke|start|stop|copy|move|test|add|import|install|expand|compress|out|select|join|split|convert|where|foreach|update|clear|push|pop|rename|measure|wait|enable|disable|register)-/i.test(w)) return false;
    return !ALIASES.has(w.toLowerCase());
  };
  const last = lines.filter((l) => native(l.text)).at(-1);
  const out = [];
  for (const l of lines) {
    if (/[|{}]/.test(l.text) || !native(l.text)) continue;
    const leaves = analyzeScript(repo, {
      ...o, text: l.text.replace(/^&\s*/, '').replace(/\\/g, '/'), lineOf: () => o.lineOf(l.line),
      frame: { shell: 'bash', errexit: true, pipefail: true, origin: 'pwsh' },
    });
    for (const leaf of leaves) {
      if (leaf.verdict !== 'never' && simple && last && last !== l) {
        out.push({ ...leaf, verdict: 'never', finding: { rule: 'pwsh-last-only', file: o.file, line: o.lineOf(l.line), source: l.text.slice(0, 100), detail: { last: last.text.slice(0, 50) } } });
      } else out.push(leaf);
    }
  }
  return out;
}
