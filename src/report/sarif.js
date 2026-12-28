import { createHash } from 'node:crypto';
import { RULES, RULE_IDS } from '../rules.js';

const LEVEL = { high: 'error', medium: 'warning', low: 'note' };

export function sarif(result, version) {
  return {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [{
      tool: {
        driver: {
          name: 'cantfail',
          version,
          informationUri: 'https://github.com/Maliplt/cantfail',
          rules: RULE_IDS.map((id) => ({
            id,
            name: id,
            shortDescription: { text: RULES[id].title },
            fullDescription: { text: RULES[id].doc },
            help: { text: RULES[id].doc },
            defaultConfiguration: { level: LEVEL[RULES[id].confidence] },
          })),
        },
      },
      results: result.findings.filter((f) => f.confidence !== 'low').map((f) => ({
        ruleId: f.rule,
        ruleIndex: RULE_IDS.indexOf(f.rule),
        level: LEVEL[f.confidence],
        message: { text: `${f.command}: ${f.why} Fix: ${f.fix}` },
        locations: [{ physicalLocation: { artifactLocation: { uri: encodeURI(f.file), uriBaseId: '%SRCROOT%' }, region: { startLine: f.line } } }],
        partialFingerprints: { cantfail: createHash('sha256').update(`${f.rule}\n${f.file}\n${f.source}`).digest('hex').slice(0, 32) },
      })),
      columnKind: 'utf16CodeUnits',
    }],
  };
}
