// ------------------------------------------------------------------------------------------------
//                npmIni.test.ts - The ini decoder npm's configuration is read with, against the one OpenCode 2.2.5 bundles (item 6, round 22 B)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { openCodeIniDecode } from '../src/node/ambient/ini.js';
import { installedOpenCode } from './support/signInVariables.js';

const plain = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

/** Lines npm users write, and the edges of `ini`'s grammar: comments, escapes, quotes, literals, arrays, sections, dots, `__proto__`. */
const CORPUS = [
  '//r/:_authToken=literal-npmrc-token-0000 ; work account',
  'a=b\\;c\nb=b\\#c#d\nc=b\\x\nd=trailing\\',
  'a="quoted ; value"\nb=\'{"x":1}\'\nc="true"\nd=\'single # kept\'\ne="unterminated',
  'a = true\nb=false\nc=null\nd\ne=\nf=b=c',
  'key[]=1\nkey[]=2\none[]=only\nplain=1\nplain[]=2',
  '[section]\nx=1\n[a.b]\ny=2\n[a\\.c]\nz=3\n[a]\nw=4',
  '__proto__=x\n[__proto__]\ny=1\n[ok]\n__proto__=z',
  '  spaced key  =  spaced value  \n\tindented=1',
  'x=1\r\ny=2\r\r\nz=3',
  '; comment\n# comment\n  ; indented comment\n   \n=novalue\nafter=1',
  's=1\n[s]\nk=v\nt=\n[t]\nk=v',
  'u=ü;x\nv=日本#語',
  '"quoted key"=1\n\'single key\'=2\nk\\;ey=3',
];

test('the port decodes npm\'s files as ini does: a value cut at its first unescaped ; or #, \\; and \\# unescaped, quotes JSON-parsed', () => {
  assert.deepEqual(plain(openCodeIniDecode(CORPUS[0]!)), { '//r/:_authToken': 'literal-npmrc-token-0000' });
  assert.deepEqual(plain(openCodeIniDecode(CORPUS[1]!)), { a: 'b;c', b: 'b#c', c: 'b\\x', d: 'trailing\\' });
  assert.deepEqual(plain(openCodeIniDecode(CORPUS[2]!)), { a: 'quoted ; value', b: { x: 1 }, c: true, d: 'single # kept', e: '"unterminated' });
  assert.deepEqual(plain(openCodeIniDecode(CORPUS[3]!)), { a: true, b: false, c: null, d: true, e: '', f: 'b=c' });
  assert.deepEqual(plain(openCodeIniDecode(CORPUS[4]!)), { key: ['1', '2'], one: ['only'], plain: ['1', '2'] });
  assert.deepEqual(plain(openCodeIniDecode(CORPUS[5]!)), { section: { x: '1' }, a: { w: '4', b: { y: '2' } }, 'a.c': { z: '3' } });
  assert.deepEqual(plain(openCodeIniDecode(CORPUS[10]!)), { s: '1', t: { k: 'v' } });
});

const binary = installedOpenCode();

/** The bundled `ini` module, cut from the binary by its own shape: its `hasOwnProperty` prologue through its exports. */
function bundledIni(text: string): (source: string) => unknown {
  const decode = text.indexOf('bracketedArray=t.bracketedArray!==!1;let s=Object.create(null)');
  const opening = /=[\w$]+\(function\(([\w$]+),([\w$]+)\)\{(var\{hasOwnProperty:[\w$]+\}=Object\.prototype,)/gu;
  let start: RegExpExecArray | undefined;
  for (const match of text.slice(Math.max(0, decode - 8_000), decode).matchAll(opening)) start = match;
  assert.ok(decode > 0 && start, 'the binary bundles ini');
  const from = Math.max(0, decode - 8_000) + start.index + start[0].length - start[3]!.length;
  const exports = `${start[2]}.exports={parse:`;
  const end = text.indexOf('}', text.indexOf(exports, from) + exports.length);
  const bundled = { exports: {} as { decode?: (source: string) => unknown } };
  new Function(start[1]!, start[2]!, text.slice(from, end + 1))({}, bundled);
  return bundled.exports.decode!;
}

test('the port decodes every line of the corpus exactly as the ini OpenCode bundles does', {
  skip: binary === undefined && 'no installed OpenCode named by AGEN_AI_OPENCODE_BINARY (a copy outside the real home)', timeout: 60_000 }, () => {
  const decode = bundledIni(readFileSync(binary!).toString('latin1'));
  for (const source of CORPUS) assert.deepEqual(openCodeIniDecode(source), decode(source), JSON.stringify(source));
});
