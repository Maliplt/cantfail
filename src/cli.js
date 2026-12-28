import { readFileSync } from 'node:fs';
import { UsageError, scan } from './index.js';
import { github } from './report/github.js';
import { sarif } from './report/sarif.js';
import { explainRule, listRules, text } from './report/text.js';
import { RULES } from './rules.js';

const version = () => JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

const HELP = `cantfail: find the CI checks that can never go red

Usage
  npx cantfail [folder] [options]

It reads .github/workflows, .gitlab-ci.yml, package.json scripts, shell
scripts, Makefiles and git hooks, follows every step to the checks it runs,
and tells you which of them can never fail. It changes nothing and runs
nothing from your repository.

Options
  --prove            show it: run each finding's control flow in a real shell,
                     with every command replaced by a harmless stub
  --all              also list low confidence findings (marked as non-blocking,
                     handled later, repair commands)
  --fail-on <level>  exit with 1 on: high (default), medium, never
  --json             print the full result as JSON
  --sarif            print SARIF 2.1.0 for code scanning
  --github           print annotations for a GitHub Actions log
  --rules            list the rules
  --explain <rule>   explain one rule
  -h, --help         this text
  -v, --version      print the version

Examples
  npx cantfail
  npx cantfail ../api --prove
  npx cantfail --sarif > cantfail.sarif

Silence a finding with a comment on the line or above it, with a reason:
  - run: npm run lint || true  # cantfail-ignore: advisory until we fix #12
In package.json: "cantfail": { "ignore": { "lint": "advisory for now" } }

Exit codes
  0  nothing found at the chosen level
  1  findings at the chosen level
  2  wrong usage or an internal error`;

class Args {
  constructor(argv) {
    this.dir = null;
    this.failOn = 'high';
    this.format = 'text';
    const take = (i, name) => {
      const eq = argv[i].indexOf('=');
      if (eq > 0) return [argv[i].slice(eq + 1), i];
      if (argv[i + 1] === undefined) throw new UsageError(`${name} needs a value`);
      return [argv[i + 1], i + 1];
    };
    for (let i = 0; i < argv.length; i++) {
      const a = argv[i];
      const name = a.startsWith('--') ? a.split('=')[0] : a;
      if (name === '-h' || name === '--help') this.help = true;
      else if (name === '-v' || name === '--version') this.version = true;
      else if (name === '--prove') this.prove = true;
      else if (name === '--all') this.all = true;
      else if (name === '--rules') this.rules = true;
      else if (['--json', '--sarif', '--github'].includes(name)) {
        if (this.format !== 'text') throw new UsageError(`--${this.format} and ${name} cannot be used together`);
        this.format = name.slice(2);
      } else if (name === '--explain') [this.explain, i] = take(i, name);
      else if (name === '--fail-on') {
        [this.failOn, i] = take(i, name);
        if (!['high', 'medium', 'never'].includes(this.failOn)) throw new UsageError(`--fail-on takes high, medium or never, not "${this.failOn}"`);
      } else if (a.startsWith('-') && a !== '-') throw new UsageError(`Unknown option ${a}. Try --help.`);
      else if (this.dir !== null) throw new UsageError(`One folder at a time, please: "${this.dir}" and "${a}"`);
      else this.dir = a;
    }
  }
}

export function useColor(stream, env = process.env) {
  if (env.FORCE_COLOR !== undefined && env.FORCE_COLOR !== '') return env.FORCE_COLOR !== '0' && env.FORCE_COLOR !== 'false';
  if (env.NO_COLOR) return false;
  return !!stream.isTTY && env.TERM !== 'dumb';
}

/** @param {string[]} argv @returns {Promise<number>} exit code */
export async function main(argv) {
  const out = (s) => new Promise((done) => { process.stdout.write(`${s}\n`, () => done()); });
  process.stdout.on('error', (e) => { if (e.code === 'EPIPE') process.exit(0); });
  try {
    const args = new Args(argv);
    const color = useColor(process.stdout);
    if (args.help) { await out(HELP); return 0; }
    if (args.version) { await out(version()); return 0; }
    if (args.rules) { await out(listRules(color)); return 0; }
    if (args.explain) {
      if (!Object.hasOwn(RULES, args.explain)) throw new UsageError(`No rule called "${args.explain}". See --rules.`);
      await out(explainRule(args.explain, color));
      return 0;
    }
    const result = scan(args.dir ?? '.', { prove: args.prove });
    if (args.format === 'json') await out(JSON.stringify({ version: version(), ...result }, null, 2));
    else if (args.format === 'sarif') await out(JSON.stringify(sarif(result, version()), null, 2));
    else if (args.format === 'github') await out(github(result, args));
    else await out(text(result, { color, all: args.all, prove: args.prove, width: process.stdout.columns }));
    const bad = result.findings.some((f) => f.confidence === 'high' || (args.failOn === 'medium' && f.confidence === 'medium'));
    return bad && args.failOn !== 'never' ? 1 : 0;
  } catch (e) {
    if (e instanceof UsageError) {
      process.stderr.write(`cantfail: ${e.message}\n`);
      return 2;
    }
    process.stderr.write(`cantfail: internal error: ${e?.message ?? e}\n`);
    if (process.env.CANTFAIL_DEBUG) process.stderr.write(`${e?.stack}\n`);
    else process.stderr.write('Set CANTFAIL_DEBUG=1 for details.\n');
    return 2;
  }
}
