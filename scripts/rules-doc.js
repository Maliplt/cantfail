// Writes docs/RULES.md from src/rules.js. Run: npm run docs
import { writeFileSync } from 'node:fs';
import { RULES, RULE_IDS } from '../src/rules.js';

const out = ['# Rules', '', 'Made from `src/rules.js` with `npm run docs`. Confidence can go down, never up, when cantfail sees signs of intent or of later handling.', ''];
for (const id of RULE_IDS) out.push(`## ${id}`, '', `**${RULES[id].title}** (${RULES[id].confidence} confidence)`, '', RULES[id].doc, '');
writeFileSync(new URL('../docs/RULES.md', import.meta.url), out.join('\n'));
