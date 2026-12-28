// Globs for file lists. Two dialects: the shell/test-runner one (braces,
// extglob-ish alternation, **) and GitHub's path filter one.

function escape(c) {
  return /[.+^$()|\\/{}[\]]/.test(c) ? `\\${c}` : c;
}

/** @param {string} glob @returns {string[]} */
export function expandBraces(glob, budget = { left: 2000 }) {
  const start = glob.indexOf('{');
  if (start < 0 || budget.left-- <= 0) return [glob];
  let depth = 0;
  const parts = [];
  let from = start + 1;
  for (let i = start; i < glob.length; i++) {
    const c = glob[i];
    if (c === '{') depth++;
    else if (c === ',' && depth === 1) { parts.push(glob.slice(from, i)); from = i + 1; }
    else if (c === '}' && --depth === 0) {
      if (!parts.length) return [glob];
      parts.push(glob.slice(from, i));
      return parts.flatMap((p) => expandBraces(glob.slice(0, start) + p + glob.slice(i + 1), budget));
    }
  }
  return [glob];
}

/** @param {string} glob @param {{github?: boolean}} [opts] */
export function globToRegExp(glob, { github = false } = {}) {
  let out = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        while (glob[i + 1] === '*') i++;
        if (glob[i + 1] === '/') {
          i++;
          while (glob.startsWith('**/', i + 1)) i += 3; // **/**/ says the same, slowly
          out += '(?:.*/)?';
        } else out += '.*';
      } else out += '[^/]*';
    } else if (c === '?') {
      if (github) out += '?'; // zero or one of the preceding character
      else out += '[^/]';
    } else if (c === '+' && github) out += '+';
    else if (c === '[') {
      const end = glob.indexOf(']', i + 2);
      if (end < 0) out += '\\[';
      else {
        out += `[${glob.slice(i + 1, end).replace(/^!/, '^').replace(/\\/g, '\\\\')}]`;
        i = end;
      }
    } else if (!github && /[?*+@!]/.test(c) && glob[i + 1] === '(') {
      const end = glob.indexOf(')', i);
      if (end < 0) return /^/;
      out += c === '!' ? '[^/]*' : `(?:${glob.slice(i + 2, end).split('|').map((x) => x.split('').map(escape).join('')).join('|')})${c === '@' ? '' : c}`;
      i = end;
    } else if (c === '\\' && glob[i + 1]) out += escape(glob[++i]);
    else out += escape(c);
  }
  try {
    return new RegExp(`^${out}$`);
  } catch {
    return /^/; // when in doubt, it matches
  }
}

/** Does any file match? @param {string} glob @param {string[]} files */
export function anyMatch(glob, files) {
  // extglob with ? * + @ ! before "(" is rare in scripts; treat as matching.
  if (/[?*+@!]\(/.test(glob)) return true;
  if (glob.split('{').length > 11) return true; // too many combinations to try
  const res = expandBraces(glob.replace(/^\.\//, '')).map((g) => globToRegExp(g));
  return files.some((f) => res.some((r) => r.test(f)));
}
