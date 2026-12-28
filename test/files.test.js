// YAML line numbers, conditions, package.json lines, Makefiles, globs.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readCondition } from '../src/expr.js';
import { anyMatch, globToRegExp } from '../src/glob.js';
import { parseMakefile } from '../src/make.js';
import { joinRel, scriptLines } from '../src/repo.js';
import { readYaml } from '../src/yaml.js';

test('YAML: block scalars point at the right line', () => {
  const src = '\uFEFFa: 1\r\nlit: |2-\r\n    one\r\n\r\n  three\r\nfold: >-\r\n  aa bb\r\n  cc\r\n\r\n  dd ee\r\nplain: x y\r\nq: "a\\nb"\r\n';
  const d = readYaml(src).docs[0];
  assert.equal(d.get('lit').text, '  one\n\nthree');
  assert.equal(d.get('lit').lineMap()(1), 3);
  assert.equal(d.get('lit').lineMap()(3), 5);
  assert.equal(d.get('fold').text, 'aa bb cc\ndd ee');
  assert.equal(d.get('fold').lineMap()(2), 10);
  assert.equal(d.get('plain').line, 11);
  assert.equal(d.get('q').text, 'a\nb');
});

test('YAML: anchors, merges, flow, several documents, on:', () => {
  const { docs, errors } = readYaml('x: &a {k: [1, "t"], z: 0}\ny:\n  <<: *a\n  z: 5\non: push\n---\nz: !ref [a]\n');
  assert.equal(errors.length, 0);
  assert.deepEqual(docs[0].get('y', 'k').list(), ['1', 't']);
  assert.equal(docs[0].get('y', 'z').value, 5);
  assert.equal(docs[0].get('on').text, 'push');
  assert.equal(docs[1].get('z').tag, '!ref');
  assert.deepEqual(readYaml('').docs, []);
  assert.ok(readYaml('a: [1\nb: }').errors.length);
});

test('conditions, the way GitHub reads them', () => {
  const kind = (s) => readCondition(s).kind;
  for (const s of ['false', '${{ false }}', "github.ref == 'a' && false", "'a' == 'b'", '0', '!true']) assert.equal(kind(s), 'false', s);
  for (const s of ['true', 'true || x', "'A' == 'a'"]) assert.equal(kind(s), 'true', s);
  for (const s of ['${{ x }} == 1', '${{ false }}\n', ' ${{ x }}', '${{ a }} && ${{ b }}', '!${{ x }}']) assert.equal(kind(s), 'text', s);
  for (const s of ['always()', "contains(needs.*.result, 'failure')", "github.event['x']", "${{ 'x }}' == a }}", '', 'not valid ((']) assert.equal(kind(s), 'dynamic', s);
});

test('package.json script lines', () => {
  const text = '{\n  "x": {"scripts": {"no": 1}},\n  "scripts": {\n    "a": "\\"q\\" {",\n\n    "b": "x"\n  }\n}';
  assert.deepEqual([...scriptLines(text)], [['a', 4], ['b', 6]]);
});

test('Makefile', () => {
  const mk = parseMakefile('X := 1\nSHELL := /bin/bash\n.SHELLFLAGS := -eu -o pipefail -c\n.PHONY: a\nFILES = $(wildcard *.c)\na: b | c ## help\n\t@echo $(X) $$HOME \\\n\t  more\n\t-rm x\nb:; echo inline\n');
  assert.equal(mk.first, 'a');
  assert.deepEqual(mk.frame, { shell: 'bash', errexit: true, pipefail: true });
  const a = mk.targets.get('a');
  assert.deepEqual(mk.deps(a), ['b', 'c']);
  assert.deepEqual(mk.recipes(a).map((r) => [r.line, r.ignore]), [[7, false], [9, true]]);
  assert.match(mk.recipes(a)[0].text, /^echo 1 \$HOME/);
  assert.equal(mk.recipes(mk.targets.get('b'))[0].text, 'echo inline');
});

test('globs and paths', () => {
  assert.ok(anyMatch('test/**/*.{js,ts}', ['test/a/b.ts']));
  assert.ok(anyMatch('./a?/[bc].js', ['ax/b.js']));
  assert.ok(!anyMatch('test/*.js', ['test/a/b.js']));
  assert.ok(globToRegExp('**.md', { github: true }).test('docs/a/b.md'));
  assert.ok(globToRegExp('src/**', { github: true }).test('src/a/b'));
  assert.equal(joinRel('a', '../b'), 'b');
  assert.equal(joinRel('a', '../../b'), null);
  assert.equal(joinRel('', 'C:\\x'), null);
  assert.equal(joinRel('', '.\\a\\b.sh'), 'a/b.sh');
});
