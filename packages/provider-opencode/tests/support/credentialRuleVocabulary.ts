import { describe } from 'node:test';

import { credentialCaseTest } from './credentialCaseLog.js';
import { verify } from './credentialRulePublication.js';
import type { D56Claim } from './d56Oracle.js';

const test = credentialCaseTest('G-O1');

const genuine = ['Basic', 'Bearer', 'Concealed', 'Digest', 'DPoP', 'GNAP', 'HOBA', 'Mutual', 'Negotiate', 'OAuth', 'PrivateToken',
  'SCRAM-SHA-1', 'SCRAM-SHA-256', 'vapid', 'AWS4-HMAC-SHA256', 'Signature'];
const distinct = ['Api-Token', 'Api-Key', 'Bearer', 'ApiKey', 'Basic', 'Token', 'DPoP'];
const terms = ['key', 'token', 'secret', 'auth', 'pass', 'pwd', 'cred', 'cookie', 'signature', 'jwt', 'bearer', 'dsn'];
export const spaces = [0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0x85, 0xa0, 0x1680,
  ...Array.from({ length: 11 }, (_, index) => 0x2000 + index), 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff];
export const lengths = [1, 3, 8, 15, 16];

function lookalikes(word: string): readonly string[] {
  return [
    ...[...word].flatMap((letter, at) => {
      const alike = ({ s: ['ſ'], k: ['K'], i: ['ı', 'İ'] } as Readonly<Record<string, readonly string[]>>)[letter.toLowerCase()] ?? [];
      return alike.map((alternate) => word.slice(0, at) + alternate + word.slice(at + 1));
    }),
    [...word].map((letter) => String.fromCharCode(letter.charCodeAt(0) + 0xfee0)).join(''),
    [...word].map((letter) => /[a-z]/i.test(letter) ? String.fromCodePoint(0x1d400 + letter.toUpperCase().charCodeAt(0) - 65) : letter).join(''),
  ];
}

const variants = [...new Set([...genuine, ...distinct].flatMap((word) =>
  [word, word.toLowerCase(), word.toUpperCase(), ...lookalikes(word)]))];
const names = [...new Set(terms.flatMap((word) => [word, word.toUpperCase(), ...lookalikes(word)]))];
const genuineLower = genuine.map((scheme) => scheme.toLowerCase());

/** Each learning position gets its own fake token so another entry cannot hide a classification failure. */
export function schemeFixture(padding: string, separator: string, length: number) {
  const claims: D56Claim[] = [];
  const probes: string[] = [];
  const servers: Record<string, { type: string; url: string; headers: Record<string, string> }> = {};
  let id = 0;
  const seed = () => String.fromCharCode(0x2500 + id).repeat(length);
  const add = (name: string, value: string) => {
    servers['fixture-' + id++] = { type: 'remote', url: 'http://127.0.0.1:1', headers: { [name]: value } };
  };
  // U+0085 is Unicode White_Space. The OpenCode JSON entry retains it and the JS source's scheme grammar treats it as literal.
  const recognizedSpace = padding !== '\u0085' && separator !== '\u0085';
  for (const word of variants) {
    const real = genuineLower.includes(word.toLowerCase()) && /^[\x00-\x7f]+$/.test(word);
    const registered = distinct.includes(word);
    for (const name of ['X-Example', 'X-Api-Key']) {
      const token = seed();
      const unpadded = word + separator + token;
      const text = padding + unpadded + padding;
      add(name, text);
      const named = name === 'X-Api-Key';
      const floor = recognizedSpace && named && real;
      const single = recognizedSpace && registered && length >= 16;
      if ((floor && length >= 8) || single) claims.push({ text: token });
      const scheme = floor || single;
      if (named && [...text].length >= 8) {
        const start = padding.length + word.length + separator.length;
        claims.push({ text, token: scheme ? [start, start + token.length] : undefined });
        if (padding) claims.push({ text: unpadded, wholeOnly: true });
      }
      const half = token.slice(0, Math.ceil(length / 2));
      probes.push(half + ' is a sample.');
      if (named) probes.push('Memo=' + padding + word + separator + half);
    }
  }
  for (const name of names) {
    const token = seed();
    const plain = padding + token + padding;
    add('X-' + name, plain);
    if (/^[\x00-\x7f]+$/.test(name)) {
      if (plain.length >= 8) {
        claims.push({ text: plain });
        if (padding) claims.push({ text: token, wholeOnly: true });
      }
    }
    probes.push('Value: ' + plain + '.', 'Memo=' + token);
  }
  return { effective: { mcp: { servers } }, claims, probes };
}

export function registerPublicVocabulary(rows: readonly (readonly [number, readonly number[]])[]) {
  describe('item 6 vocabulary, Unicode padding and token lengths on public output', { concurrency: 4 }, () => {
    for (const [code, lengths] of rows) {
      const space = String.fromCodePoint(code);
      const label = 'U+' + code.toString(16).toUpperCase().padStart(4, '0');
      for (const length of lengths) {
        for (const [where, padding, separator] of [['padding', space, ' '], ['separator', '', space]] as const) {
          test(label + ' ' + where + ' / token ' + length, async () => {
            const { effective, probes, claims } = schemeFixture(padding, separator, length);
            await verify({ effective }, probes, claims);
          });
        }
      }
    }
  });
}

export function registerAuthorizationVocabulary() {
  test('Authorization accepts ASCII scheme tokens', async () => {
    const claims: D56Claim[] = [];
    const probes: string[] = [];
    const words = [['Bot', true], ['BoK', false], ['scheme', true], ['ſcheme', false]] as const;
    const servers = Object.fromEntries(words.map(([word, scheme], index) => {
      const token = String.fromCharCode(0x2500 + index).repeat(8);
      const text = word + ' ' + token;
      claims.push({ text, token: scheme ? [text.length - token.length, text.length] : undefined });
      if (scheme) claims.push({ text: token });
      probes.push('Show ' + token + '.', 'Memo=' + text.slice(0, -4));
      return ['fixture-' + index, { type: 'remote', url: 'http://127.0.0.1:1', headers: { Authorization: text } }];
    }));
    await verify({ effective: { mcp: { servers } } }, probes, claims);
  });
}
