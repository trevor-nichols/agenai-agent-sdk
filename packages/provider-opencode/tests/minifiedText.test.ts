// ------------------------------------------------------------------------------------------------
//                minifiedText.test.ts - A census's recorded code is found in another build whatever local names its minifier chose (round 32)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { minifiedOccurrences } from './support/minifiedText.js';

// As 2.2.5's darwin-arm64 and linux-x64 builds hold OpenCode's `{env:NAME}` substitution.
const DARWIN = 'e.text.replace(/\\{env:([^}]+)\\}/g,(d,f)=>{let y=(e.env?.[f]??process.env[f])||"";return a?JSON.stringify(y).slice(1,-1):y})';
const LINUX = 'let r=(s)=>e.text.replace(/\\{env:([^}]+)\\}/g,(c,l)=>{let E=(e.env?.[l]??process.env[l])||"";return s?JSON.stringify(E).slice(1,-1):E}),n=1';
const SPREAD = 'accessKeyId:s.accessKeyId,...s.sessionToken===void 0?{}:{sessionToken:s.sessionToken}';

test('recorded code is found in a build that renamed its locals, each recorded name bound to the one that build chose', () => {
  const occurrences = minifiedOccurrences(LINUX, DARWIN);
  assert.equal(occurrences.length, 1, 'found once in the build that renamed its locals');
  const [found] = occurrences;
  assert.equal(LINUX.slice(found!.start, found!.end), DARWIN.replace(/\(d,f\)/u, '(c,l)').replace(/\by\b/gu, 'E').replace(/\[f\]/gu, '[l]').replace('return a', 'return s'));
  assert.deepEqual(found!.names, { e: 'e', d: 'c', f: 'l', y: 'E', a: 's' });
  assert.deepEqual(minifiedOccurrences(`x;${SPREAD.replaceAll('s.', 'a.')}`, SPREAD).map(({ names }) => names), [{ s: 'a' }], 'a spread\'s operand is a local');
});

test('only locals are renamed: a name used inconsistently, or a changed property, key, string, regular expression or keyword, is another text', () => {
  for (const [what, text] of [
    ['one local renamed two ways', LINUX.replace('process.env[l]', 'process.env[m]')],
    ['a property', LINUX.replace('e.text.replace', 'e.body.replace')],
    ['a string', LINUX.replace('||""', '||"-"')],
    ['a regular expression', LINUX.replace('{env:', '{var:')],
    ['a keyword', LINUX.replace('let E', 'var E')],
    ['a global', LINUX.replace('JSON.stringify', 'JSOX.stringify')],
  ] as const) assert.deepEqual(minifiedOccurrences(text, DARWIN), [], what);
  assert.deepEqual(minifiedOccurrences('{credentials:{ix:a.id}}', '{id:s.id}'), [], 'a key, however short');
  assert.deepEqual(minifiedOccurrences('{credentials:{id:a.id}}', '{id:s.id}').map(({ names }) => names), [{ s: 'a' }]);
  assert.deepEqual(minifiedOccurrences(`x${SPREAD}`.replace('accessKeyId:s.', 'accessKeyId:xs.'), SPREAD), [], 'no local starts inside a longer name');
});
