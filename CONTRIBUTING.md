# Contributing

False alarms are the most useful reports. Please include the few lines of the workflow or script.

```sh
npm install
npm test                     # everything, with 250 random scripts
FUZZ=4000 npm test           # more random scripts
npm run demo                 # the output in the README
npm run docs                 # writes docs/RULES.md from src/rules.js
```

A new rule needs a text in `src/rules.js`, one test that finds it and one look-alike that stays quiet in `test/rules.test.js`.

`assets/demo.svg` was made from the real output of `FORCE_COLOR=1 npm run -s demo`.

Where things are: `src/shell/` parses shell and works out exit codes, `src/commands.js` knows which commands are checks, `src/analyze.js` follows scripts, `src/github.js`, `src/gitlab.js` and `src/hooks.js` read the CI files, `src/settle.js` sets the confidence, `src/prove.js` runs the skeletons.
