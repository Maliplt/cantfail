// https://docs.github.com/actions/reference/workflow-commands-for-github-actions

import { printable, quietChecks } from './text.js';

const data = (s) => String(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
const prop = (s) => data(s).replace(/:/g, '%3A').replace(/,/g, '%2C');

export function github(raw, { all } = {}) {
  const result = printable(raw);
  const lines = result.findings
    .filter((f) => all || f.confidence !== 'low')
    .map((f) => `::${f.confidence === 'high' ? 'error' : 'warning'} file=${prop(f.file)},line=${f.line},title=${prop(`cantfail: ${f.title}`)}::${data(`${f.command}: ${f.why} Fix: ${f.fix}`)}`);
  const quiet = quietChecks(result);
  if (result.never) lines.push(`${result.never} of ${result.total} checks in this repo can never fail`);
  else if (!result.total) lines.push('cantfail: no checks found');
  else if (quiet) lines.push(`cantfail: ${result.total - quiet} of ${result.total} checks can fail, the rest is silenced or low confidence (--all)`);
  else lines.push(`cantfail: all ${result.total} checks can fail`);
  return lines.join('\n');
}
