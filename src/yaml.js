// Thin layer over the `yaml` package: plain values together with line numbers.

import { LineCounter, isAlias, isMap, isScalar, isSeq, parseAllDocuments } from 'yaml';

/** A YAML value that knows where it is. */
export class Node {
  constructor(n, file) {
    this.n = n;
    this.file = file;
  }

  #real() {
    let n = this.n;
    for (let i = 0; isAlias(n) && i < 20; i++) n = n.resolve(this.file.doc);
    return n;
  }

  get kind() {
    const n = this.#real();
    if (isMap(n)) return 'map';
    if (isSeq(n)) return 'seq';
    if (isScalar(n)) return n.value === null ? 'null' : 'scalar';
    return 'null';
  }

  /** 1-based line where the value starts. */
  get line() {
    const n = this.#real();
    return n?.range ? this.file.lines.linePos(n.range[0]).line : 1;
  }

  get value() {
    const n = this.#real();
    return isScalar(n) ? n.value : undefined;
  }

  /** The scalar as text ("true" for true), or undefined. */
  get text() {
    const n = this.#real();
    if (!isScalar(n) || n.value === null) return undefined;
    if (typeof n.value === 'string') return n.value;
    return n.source ?? String(n.value);
  }

  get tag() {
    return this.#real()?.tag;
  }

  /** @returns {{key: string, keyLine: number, value: Node}[]} */
  entries(depth = 0) {
    const n = this.#real();
    if (!isMap(n) || depth > 8) return [];
    const out = [];
    for (const p of n.items) {
      if (isScalar(p.key) && p.key.value === '<<') {
        const v = new Node(p.value, this.file);
        for (const src of v.kind === 'seq' ? v.items() : [v]) {
          for (const e of src.entries(depth + 1)) if (!out.some((x) => x.key === e.key)) out.push(e);
        }
        continue;
      }
      const key = isScalar(p.key) ? String(p.key.source ?? p.key.value) : '';
      const line = p.key?.range ? this.file.lines.linePos(p.key.range[0]).line : this.line;
      const entry = { key, keyLine: line, value: new Node(p.value, this.file) };
      const old = out.findIndex((x) => x.key === key);
      if (old >= 0) out[old] = entry;
      else out.push(entry);
    }
    return out;
  }

  items() {
    const n = this.#real();
    return isSeq(n) ? n.items.map((x) => new Node(x, this.file)) : [];
  }

  entry(key) {
    return this.entries().find((e) => e.key === key);
  }

  /** @returns {Node|undefined} */
  get(...keys) {
    let cur = this;
    for (const k of keys) {
      const e = cur?.entry(k);
      if (!e) return undefined;
      cur = e.value;
    }
    return cur;
  }

  /** The text, or the texts of a list. */
  list() {
    if (this.kind === 'seq') return this.items().map((x) => x.text).filter((x) => x !== undefined);
    return this.text === undefined ? [] : [this.text];
  }

  /**
   * Maps a line of a (block) scalar to a line of the file.
   * Folded scalars join lines, so those point at the start of the text.
   * @returns {(line: number) => number}
   */
  lineMap() {
    const n = this.#real();
    const start = this.line;
    if (!isScalar(n) || !n.type?.startsWith('BLOCK')) return () => start;
    if (n.type === 'BLOCK_LITERAL') return (l) => start + l;
    // Folded: find the source line that contains the wanted output line.
    const src = this.file.text.slice(n.range[0], n.range[1]).split('\n').slice(1);
    const text = String(n.value).split('\n');
    return (l) => {
      const want = (text[l - 1] ?? '').trim().slice(0, 12);
      const i = src.findIndex((s) => want && s.trim().startsWith(want));
      return start + (i < 0 ? 1 : i + 1);
    };
  }
}

/**
 * @param {string} text
 * @returns {{docs: Node[], errors: {message: string, line: number}[]}}
 */
export function readYaml(text) {
  const clean = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const lines = new LineCounter();
  let docs;
  try {
    docs = parseAllDocuments(clean, { lineCounter: lines, uniqueKeys: false, strict: false, logLevel: 'silent', merge: false });
  } catch (e) {
    return { docs: [], errors: [{ message: String(e.message).split('\n')[0], line: 1 }] };
  }
  if (!Array.isArray(docs)) docs = [docs];
  const errors = docs.flatMap((d) => d.errors).map((e) => ({
    message: e.message.split('\n')[0],
    line: e.linePos?.[0]?.line ?? 1,
  }));
  return { docs: docs.filter((d) => d.contents).map((doc) => new Node(doc.contents, { doc, lines, text: clean })), errors };
}
