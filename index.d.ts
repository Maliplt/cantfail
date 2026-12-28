export type Confidence = 'high' | 'medium' | 'low';

export interface Place {
  file: string;
  kind: 'github' | 'gitlab' | 'hook' | 'script';
  job: string;
  step?: string;
  line: number;
}

export interface Finding {
  rule: string;
  title: string;
  confidence: Confidence;
  /** The maintainer wrote that the check is non-blocking. */
  declared: boolean;
  file: string;
  line: number;
  source: string;
  command: string;
  /** All checks this one line switches off. */
  commands: string[];
  category: string;
  checkFile: string;
  checkLine: number;
  via: string[];
  places: Place[];
  why: string;
  fix: string;
  notes: string[];
  /** Only with `prove`. */
  simulation?:
    | { status: 'proved'; shell: string; paths: number; exitCodes: number[]; skeleton: string }
    | { status: 'not-simulated'; reason: string };
}

export interface Result {
  root: string;
  files: string[];
  hasCi: boolean;
  /** Number of checks. */
  total: number;
  /** Checks that can never fail (high and medium confidence). */
  never: number;
  /** Checks that can turn their own job red, but not the run (job level continue-on-error, allow_failure). */
  jobOnly: number;
  checks: { command: string; category: string; file: string; line: number; via: string[]; places: Place[]; verdict: 'can' | 'maybe' | 'never' | 'job-only' | 'never-low' | 'suppressed' }[];
  findings: Finding[];
  suppressed: { rule: string; file: string; line: number; command: string; reason: string }[];
  refuted: number;
  notes: string[];
}

export interface Rule {
  title: string;
  confidence: Confidence;
  doc: string;
}

export const RULES: Record<string, Rule>;
export const RULE_IDS: string[];
export class UsageError extends Error {}
export function scan(dir: string, options?: { prove?: boolean }): Result;
