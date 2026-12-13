import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';

import { logCredentialCases } from './credentialCaseLog.js';
import { publishedMessageBatch } from './credentialReferenceSources.js';
import { CREDENTIAL_MATRIX_ROUTES } from './credentialSourceFixtures.js';
import { d56ReferenceSpans, type D56Spelling } from './d56Reference.js';

// Item 6's IANA and widely deployed scheme list, plus the exact-spelling single-token rule.
const genuine = ['Basic', 'Bearer', 'Concealed', 'Digest', 'DPoP', 'GNAP', 'HOBA', 'Mutual', 'Negotiate', 'OAuth',
  'PrivateToken', 'SCRAM-SHA-1', 'SCRAM-SHA-256', 'vapid', 'AWS4-HMAC-SHA256', 'Signature'];
const single = ['Basic', 'Bearer', 'DPoP', 'Token', 'ApiKey', 'Api-Key', 'Api-Token'];
export const names = [...new Set([...genuine, ...single])];
export const lengths = [1, 3, 8, 15, 16];
export const fake = 'test-value-0000x';
export const whitespace = [0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0x85, 0xa0, 0x1680,
  ...Array.from({ length: 11 }, (_, offset) => 0x2000 + offset), 0x2028, 0x2029, 0x202f, 0x205f, 0x3000];
export const nearWhitespace = [0x180e, 0x200b, 0xfeff];
const lookalikes: Readonly<Record<string, readonly string[]>> = { s: ['ſ'], k: ['K'], i: ['ı', 'İ'], a: ['а'], o: ['ο'] };
export const identity = (text: string) => text;
const json = (text: string) => JSON.stringify(text).slice(1, -1);
// Writing each unit independently gives the oracle the exact position of the encoded token.
const quote = (text: string) => Array.from(text, (letter) => {
  if (!/[a-zA-Z]/u.test(letter)) return json(letter);
  return '\\u' + letter.charCodeAt(0).toString(16).padStart(4, '0');
}).join('');
const percent = (text: string) => encodeURIComponent(text).replace(/[sS]/gu, (letter) =>
  '%' + letter.charCodeAt(0).toString(16).toUpperCase());

export const routes = [
  { name: 'declared', key: 'application', label: 'explicit extra secret', writer: identity, floor: 1 },
  { name: 'inherited', key: 'nativeVariable', label: 'OPENAI_API_KEY', writer: identity, floor: 1, standaloneSingle: true },
  { name: 'percent', key: 'proxyPassword', label: 'HTTPS_PROXY', writer: percent, floor: 8 },
  { name: 'JSON', key: 'authStore', label: 'OpenAI API key', writer: quote, floor: 8 },
  { name: 'TOML', key: 'mcpLiteral', label: 'mcp_servers.fixture.http_headers', writer: quote, floor: 8, header: true },
] as const;

export type Route = typeof routes[number];
interface Word { readonly text: string; readonly genuine: boolean; readonly single: boolean }
export interface Shape { readonly word: Word; readonly token: string; readonly padding: string; readonly separator: string }
interface Probe { readonly chunks: readonly string[]; readonly expected: string }

export function variants(name: string): Word[] {
  const registered = genuine.includes(name);
  const variants = new Map<string, Word>();
  const add = (text: string, genuine: boolean) => variants.set(text, { text, genuine, single: single.includes(text) });
  add(name, registered);
  add(name.toLowerCase(), registered);
  add(name.toUpperCase(), registered);
  add(Array.from(name, (letter) => String.fromCodePoint(letter.charCodeAt(0) + 0xfee0)).join(''), false);
  for (const [index, letter] of [...name].entries()) {
    for (const lookalike of lookalikes[letter.toLowerCase()] ?? []) {
      add(name.slice(0, index) + lookalike + name.slice(index + 1), false);
    }
  }
  return [...variants.values()];
}

function fixture(t: TestContext, route: Route, text: string) {
  const build = CREDENTIAL_MATRIX_ROUTES.find((fixture) => fixture.key === route.key && fixture.label === route.label)!.build;
  return build(t, { text, name: 'X-Fixture-Token', render: route.writer, wire: route.writer });
}

export function forms(route: Route, shape: Shape) {
  const { word, padding, separator, token } = shape;
  const whitespacePadding = padding === '' || whitespace.includes(padding.charCodeAt(0));
  const separatorIsWhitespace = whitespace.includes(separator.charCodeAt(0));
  const shortData = word.text + separator + token;
  const raw = padding + shortData + padding;
  const trimsReading = whitespacePadding || nearWhitespace.includes(padding.charCodeAt(0));
  const genuinePair = whitespacePadding && separatorIsWhitespace && word.genuine;
  const singlePair = whitespacePadding && [' ', '\t'].includes(separator) && word.single && token.length >= 16;
  const header = 'header' in route;
  const learnsToken = header && (genuinePair || singlePair) && token.length >= route.floor
    || 'standaloneSingle' in route && singlePair;
  const measured = genuinePair || header && singlePair;
  const head = word.text + separator;
  const parts = whitespacePadding ? [padding, head, token, padding] : ['', padding + head, token, padding];
  const spellings: D56Spelling[] = [];
  const samples: { text: string; token: readonly [number, number] }[] = [];
  for (const writer of new Set([identity, json, route.writer])) {
    const [left, prefix, secret, right] = parts.map(writer) as [string, string, string, string];
    const exactLength = measured ? secret.length : writer(raw).length;
    const spell = (before: string, after: string, rest = prefix, register = true) => {
      const start = before.length + rest.length;
      const token: readonly [number, number] = [start, start + secret.length];
      const text = before + rest + secret + after;
      samples.push({ text, token });
      if (register && raw.length >= route.floor) spellings.push({ text, ...(measured ? { token } : {}), exactLength });
    };
    spell(left, right);
    if (padding === '\n' || padding === '\r') spell(left, '', prefix, writer === identity);
    if (padding !== '' && trimsReading) spell('', '', writer(head), writer === identity);
    if (learnsToken) spellings.push({ text: secret });
  }
  // The percent fixture uses HTTPS_PROXY through a Rama-admitted authority.
  if (route.name === 'percent' && route.writer(raw).length >= route.floor) spellings.push({ text: route.writer(raw) });
  return { raw, samples, spellings };
}

export function probes(samples: ReturnType<typeof forms>['samples'], spellings: readonly D56Spelling[]): Probe[] {
  const unique = new Set<string>();
  const cases: Probe[] = [];
  const add = (chunks: readonly string[]) => {
    const label = JSON.stringify(chunks);
    if (unique.has(label)) return;
    unique.add(label);
    cases.push({ chunks, expected: d56ReferenceSpans(chunks.map((text) => ({ value: 0, text })), spellings).stream });
  };
  for (const { text, token: [start, end] } of samples) {
    const halfToken = start + Math.ceil((end - start) / 2);
    const halfWhole = Math.ceil(text.length / 2);
    const cuts = new Set([start, halfToken - 1, halfToken, halfWhole - 1, halfWhole, text.length]);
    for (const cut of cuts) add(['Memo=' + text.slice(0, cut) + (cut === text.length ? '! ordinary' : '')]);
    for (const cut of new Set([halfToken, halfWhole])) add(['Memo=' + text.slice(0, cut), text.slice(cut) + '! ordinary']);
    add([text.slice(start, halfToken) + ' is an ordinary label.']);
    add(['Memo=' + text.slice(start, end) + '! ordinary']);
  }
  return cases;
}

export async function verify(t: TestContext, family: string, route: Route, shape: Shape, opaque?: 'inherited' | 'declared') {
  const { raw, samples, spellings } = forms(route, shape);
  const written = route.writer(raw);
  const found = await fixture(t, route, raw);
  if (opaque !== undefined) spellings.push({ text: written });
  const cases = probes(samples, spellings);
  const env = opaque === 'inherited' ? { ...found.env, OPENAI_API_KEY: written } : found.env;
  const extra = opaque === 'declared' ? [...found.extra ?? [], written] : found.extra;
  const outputs = await publishedMessageBatch(found.config, env, cases.map(({ chunks }) => chunks), found.origins, extra);
  assert.deepEqual(outputs, cases.map(({ expected }) => expected), `${route.name} ${JSON.stringify(raw)} ${opaque ?? 'alone'}`);
  logCredentialCases('scheme', [family, route.name, shape.word.text, shape.token.length, shape.padding, shape.separator, opaque ?? 'alone'],
    cases.map(({ chunks, expected }) => [chunks, expected]));
  return cases.length;
}
