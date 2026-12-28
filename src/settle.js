// Turns a raw "never" into a finding with a confidence. This is where noise
// is kept out: signs of intent and of later handling lower the confidence.

import { RULES } from './rules.js';

const LOWER = { high: 'medium', medium: 'low', low: 'low' };

/** Words people use when they do it on purpose. */
const ON_PURPOSE = /non[- ]?(?:blocking|fatal|critical|gating|required|voting)|not (?:a )?(?:blocking|blocker|fatal|critical|required|gating)|\boptional(?:ly)?\b|allow(?:ed|s|ing)?[- _]?(?:to[- _]?|this to )?fail|may fail|can fail|might fail|will fail|expected to fail|informational|\binfo[- ]only|advisory|best[- ]effort|ignor\w* .{0,20}(?:fail|error)|(?:fail\w*|errors?|broken) .{0,40}(?:must not|should not|shouldn'?t|must never|does not|doesn'?t|do not|don'?t|won'?t|cannot|can'?t|never) (?:prevent|block|fail|stop|break|abort|matter|affect)|\breport(?:s|ing)? (?:all|any|only)\b|(?:don'?t|do not|doesn'?t|does not|shouldn'?t|should not|must not|never|won'?t|not) (?:want to )?(?:fail|block|break|error)|(?:is|'s) (?:fine|ok|okay|acceptable)\b|without (?:failing|blocking)|ignor(?:e|es|ed|ing) (?:the |any |all |lint |type |test |audit )?(?:errors?|failures?|results?|exit|warnings?)|(?:errors?|failures?) (?:are |is )?ignored|no[- ]fail\b|soft[- ]?fail|warn(?:ing)?s?[- ]only|only warn|report[- ]only|\bexperimental\b|\bflaky\b|\bnightly\b|\bcanary\b|continue (?:even|on|regardless|anyway|if)|even (?:if|when) .{0,40}fail|regardless of|known (?:issues?|failures?|to fail|broken|bug)|\bdry[- ]?run\b|\bpreview\b|tolerat|\bwarm|\bseed(?:ing)?\b|unstable|once .{0,60}(?:fixed|green|clean|pass|remov|make this)|until .{0,60}(?:fixed|green|clean|pass|stable|resolved)|\bTODO\b|\bFIXME\b|temporar/i;

/** Later steps that read a report and may fail on it. */
const REPORT_READERS = /upload-sarif|codeql-action|reviewdog|test-report|publish-unit-test|junit|test-summary|report-results|ctrf|dorny|sticky-pull-request-comment|github-script|create-or-update-comment|annotate|problem-matcher/i;

const FETCHES = /^\W*(?:fetch|download|upload|collect|print|show|list|dump|store|save|publish|report|comment|notify|prewarm|warm)\b/i;

export function saysOnPurpose(...texts) {
  return texts.some((t) => t && ON_PURPOSE.test(String(t).replace(/[_]/g, ' ')));
}

/** Comments that belong to a line range: inside it and directly above it. */
export function commentsNear(text, from, to) {
  const lines = text.split('\n');
  const out = [];
  for (let i = from - 1; i < Math.min(to, lines.length); i++) {
    const m = /(?:^|\s)#(?!!)(.*)$/.exec(lines[i] ?? '');
    if (m) out.push(m[1]);
  }
  for (let i = from - 2; i >= 0 && /^\s*#/.test(lines[i]); i--) out.push(lines[i].replace(/^\s*#/, ''));
  return out;
}

/**
 * @param {import('./analyze.js').Leaf} leaf
 * @param {{repo: object, names?: string[], comments?: string[], later?: string, soft?: string}} ctx
 */
export function settle(leaf, ctx) {
  if (leaf.verdict !== 'never' || !leaf.finding) return leaf;
  const f = { ...leaf.finding };
  const rule = RULES[f.rule];
  let confidence = f.confidence ?? rule.confidence;
  const notes = [];
  let declared = false;

  const text = ctx.repo.read(f.file) ?? '';
  const near = /package\.json$/.test(f.file) ? [] : commentsNear(text, f.line, f.line);
  const speaks = !['never-runs', 'noop-script'].includes(f.rule);
  if (f.rule === 'never-runs' && (/#\s*\S+/.test(text.split('\n')[f.line - 1] ?? '') || commentsNear(text, f.line, f.line).some((c) => /disabl|re-?enabl|frozen|freeze|until|unless|\bTODO\b|\bFIXME\b|broken|flak|skip|temporar|for now|not (?:yet|supported|working|running)|doesn'?t (?:yet )?work|issues?\/\d+|#\d+/i.test(c)))) {
    declared = true;
    confidence = 'low';
    notes.push('a comment explains why it is off');
  }
  // "echo 'lint failed (non-blocking)'" says it too.
  if (speaks && ([...(ctx.comments ?? []), ...near].some((c) => /continue-on-error\s*[:=]/.test(c)) || saysOnPurpose(...(ctx.names ?? []), ...(ctx.comments ?? []), ...near, leaf.script, f.full ?? f.source))) {
    declared = true;
    confidence = 'low';
    notes.push('marked as non-blocking on purpose');
  }
  if (leaf.fixer && ['or-true', 'continue-on-error', 'no-errexit', 'and-list-ignored', 'make-ignore', 'background', 'pipe-swallow', 'pwsh-last-only', 'forced-exit-0'].includes(f.rule)) {
    confidence = 'low';
    notes.push('the command repairs files, so a failure may not matter');
  } else if (ctx.repairs && ['or-true', 'continue-on-error', 'no-errexit', 'pipe-swallow'].includes(f.rule) && confidence !== 'low') {
    confidence = 'low';
    notes.push('the job commits what the tool changed, so a failure may not matter');
  }
  if (f.rule === 'exit-zero' && /json|sarif|checkstyle|junit|\bxml\b|>\s*\S|gitlab/i.test(leaf.full ?? leaf.command)) {
    confidence = 'low';
    notes.push('it writes a report that something else may read');
  }
  if (['or-true', 'continue-on-error', 'no-errexit', 'pipe-swallow', 'forced-exit-0', 'exit-zero', 'report-only', 'and-list-ignored'].includes(f.rule)) {
    const later = ctx.later ?? '';
    const read = [...(leaf.outputs ?? [])].find((o) => later.includes(o));
    if (read) {
      confidence = 'low';
      notes.push(`its output (${read}) is used by a later step`);
    } else if (REPORT_READERS.test(later) && (leaf.outputs?.size || /report|format|output|json|sarif|junit/i.test(leaf.command))) {
      confidence = 'low';
      notes.push('a later step publishes its report');
    }
  }
  if (f.text && /(?:fail\w*|error\w*|exit)\b.{0,60}\bas expected|\bexpected (?:to fail|failure)/i.test(f.text)) {
    confidence = 'low';
    notes.push('the script says a failure is expected');
  } else if (f.looked && confidence === 'high') {
    confidence = 'medium';
    notes.push('the script looks at the result, but no path ends with an error');
  }
  if (f.guarded && confidence === 'high') {
    confidence = 'medium';
    notes.push('it only runs in one branch of the script');
  }
  if (FETCHES.test(ctx.names?.[0] ?? '') && confidence !== 'low') {
    confidence = 'low';
    notes.push('the step prepares or reports something, it does not check');
  }
  if (confidence !== 'low' && ['or-true', 'continue-on-error', 'no-errexit', 'pipe-swallow', 'make-ignore', 'forced-exit-0', 'and-list-ignored'].includes(f.rule)
    && [leaf.script, ...(leaf.via ?? [])].some((n) => n && /(?:^|[\s:_-])(?:update|fix|report|stats|gen|generate|bench|benchmark|write|format)(?:$|[:_-])/i.test(n.replace(/^.*[\\/]/, '').replace(/\.\w+$/, '')) && !/check/i.test(n))) {
    confidence = 'low';
    notes.push('by its name, the script updates or reports something');
  }
  if (leaf.category === 'test' && ['or-true', 'continue-on-error', 'no-errexit'].includes(f.rule) && confidence === 'high' && /cov(?:erage)?\b/i.test(`${ctx.names} ${leaf.script} ${leaf.via} ${f.source}`) && /upload|codecov|coveralls/i.test(ctx.later ?? '')) {
    confidence = 'medium';
    notes.push('the job is about coverage');
  }
  if (leaf.category === 'build' && ['condition-ignored', 'no-errexit', 'pwsh-last-only', 'and-list-ignored'].includes(f.rule) && confidence !== 'low') {
    confidence = 'low';
    notes.push('a later command will probably fail when the build is missing');
  }
  if (f.lower) confidence = LOWER[confidence];
  return { ...leaf, finding: { rule: f.rule, file: f.file, line: f.line, source: f.source, detail: f.detail, proof: f.proof, confidence, declared, notes } };
}
