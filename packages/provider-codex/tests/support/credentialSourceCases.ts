import assert from 'node:assert/strict';
import test from 'node:test';

import { logCredentialCases } from './credentialCaseLog.js';
import { EXPECTED_CREDENTIAL_SOURCES as EXPECTED, type Encoding } from './credentialSourceExpectations.js';
import type { Input } from './credentialFixtureBuilders.js';
import type { MatrixRoute } from './credentialSourceFixtures.js';
import { publishedMessageBatch } from './credentialReferenceSources.js';
import { d56ReferenceSpans, type D56Spelling } from './d56Reference.js';

const identity = (text: string) => text;
const json = (text: string) => JSON.stringify(text).slice(1, -1);
const quote = (text: string) => json(text).replaceAll('S', String.raw`\u0053`).replaceAll('-', String.raw`\u002d`);
const dotenv = (text: string) => text.replace(/[\\"$]/gu, (unit) => '\\' + unit);
const percent = (text: string) => encodeURIComponent(text).replaceAll('S', '%53');
const rawColonPercent = (text: string) => percent(text).replaceAll('%3A', ':');
const form = (text: string) => percent(text).replaceAll('%20', '+');
const writers = { json: quote, toml: quote, dotenv, percent, form } satisfies Record<Encoding, (value: string) => string>;

export interface Shape {
  readonly label: string;
  readonly value: string;
  readonly reference?: string;
  readonly fallback?: string;
  readonly namedDefault?: true;
  readonly scheme?: string;
  readonly token?: string;
  readonly schemeOnly?: true;
  readonly constituent?: string;
  readonly headerName?: 'Authorization' | 'Proxy-Authorization';
}
const fallback = 'test-value-0000-default/part';
const token = 'test-value-0000-credential:/tail';
const fifteen = 'test-value-0000';
const sixteen = 'test-value-0000x';
export const shapes: readonly Shape[] = [
  { label: 'reference', value: '${FIXTURE_ORDINARY_REFERENCE}', reference: '${FIXTURE_ORDINARY_REFERENCE}' },
  { label: 'embedded default', value: `pre-\${FIXTURE_ORDINARY_REFERENCE:-${fallback}}-post`, fallback },
  { label: 'credential-named default', value: `\${FIXTURE_TOKEN:-${fallback}}`, fallback, namedDefault: true },
  { label: 'scheme word', value: 'Signature', schemeOnly: true },
  { label: 'genuine scheme with a short token', value: 'Signature abc', scheme: 'Signature', token: 'abc' },
  { label: 'genuine scheme with NEL padding', value: '\u0085Signature abc\u0085', scheme: 'Signature', token: 'abc' },
  { label: 'long-s lookalike', value: 'ſignature 7xy', scheme: 'ſignature', token: '7xy' },
  { label: 'Kelvin-sign lookalike', value: 'PrivateToKen 7xy', scheme: 'PrivateToKen', token: '7xy' },
  { label: 'genuine scheme', value: 'Signature ' + token, scheme: 'Signature', token },
  { label: 'single-token scheme with 15', value: 'Api-Token ' + fifteen, scheme: 'Api-Token', token: fifteen },
  { label: 'single-token scheme with 16', value: 'Api-Token ' + sixteen, scheme: 'Api-Token', token: sixteen },
  ...(['Authorization', 'Proxy-Authorization'] as const).map((headerName) => ({
    label: `short token at ${headerName}`, value: 'ApiKey inventory', scheme: 'ApiKey', token: 'inventory', headerName,
  })),
  { label: 'padded', value: '  Bearer ' + token + '  ', scheme: 'Bearer', token },
  { label: 'credential assembled in a mixed field', value: 'Bearer prefix-test-value-0000-component-suffix',
    scheme: 'Bearer', token: 'prefix-test-value-0000-component-suffix', constituent: 'test-value-0000-component' },
  { label: 'escaped', value: 'test-value-0000-slash:/quote"ä' },
  { label: 'doubly escaped value', value: String.raw`test-value-0000-\u002d/part` },
];

function spellings(encodings: readonly Encoding[]): readonly ((text: string) => string)[] {
  const levels = [identity, json];
  let previous = identity;
  for (const encoding of encodings) {
    const inner = previous;
    previous = (value) => writers[encoding](inner(value));
    levels.push(previous);
  }
  return levels;
}

const trimCredential = (text: string) => text.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, '');

const isHeader = (grammar: typeof EXPECTED[keyof typeof EXPECTED]['grammar']) => grammar.endsWith('-header');

export function expectedSpans(route: MatrixRoute, shape: Shape, text: string, name: 'authorization' | 'credential' | 'metadata') {
  const { origin, grammar, httpHeader, minimum } = EXPECTED[route.key];
  const spans: { text: string; token?: string; exact?: string }[] = [];
  const actual = origin !== 'configured';
  const isWholeHeader = name !== 'metadata';
  const header = isHeader(grammar);
  const whole = (!header || isWholeHeader) && (actual || shape.reference === undefined || route.wrapper !== undefined);
  const admitted = origin !== 'public' && (!shape.schemeOnly || route.wrapper !== undefined);
  const genuine = shape.scheme === 'Signature' || shape.scheme === 'Bearer';
  const single = (shape.scheme === 'Api-Token' || shape.scheme === 'Bearer') && (shape.token?.length ?? 0) >= 16;
  const authHeader = httpHeader && name === 'authorization';
  const countsAsScheme = genuine || !authHeader || (shape.scheme?.length ?? 0) < minimum;
  const learnsToken = origin !== 'public' && shape.token !== undefined && (header
    ? (authHeader || (name !== 'metadata' && genuine) || single)
    : (!route.wrapper && (['redacted-scalar', 'scheme-scalar'].includes(grammar) ? genuine || single : (grammar === 'variable' || route.key === 'dotenvAssignment') && single)));
  const floor = route.key === 'dotenvAssignment' ? 1 : minimum;
  if (admitted && whole) {
    const schemeToken = !route.wrapper && (genuine || ((header || grammar === 'scheme-scalar') && learnsToken && countsAsScheme))
      ? shape.token : undefined;
    const exact = route.boundary === 'horizontal' ? text.replace(/^[ \t]+|[ \t]+$/gu, '')
      : route.boundary === 'python-strip' ? text.replace(/^[\p{White_Space}\u001c-\u001f]+|[\p{White_Space}\u001c-\u001f]+$/gu, '')
      : text;
    if (exact.length >= floor) {
      const token = schemeToken === undefined ? {} : { token: schemeToken };
      spans.push({ text: exact, ...token });
      const trimmed = trimCredential(exact);
      if (trimmed !== exact) spans.push({ text: trimmed, ...token, exact });
    }
  }
  if (learnsToken && shape.token !== undefined && shape.token.length >= floor) spans.push({ text: shape.token });
  if (authHeader && !countsAsScheme && shape.scheme !== undefined) spans.push({ text: shape.scheme });
  if (!actual && route.wrapper === undefined && shape.fallback !== undefined && (whole || shape.namedDefault)) spans.push({ text: shape.fallback });
  return spans;
}

export interface SourceSelection {
  readonly allShapes: boolean;
  readonly allCuts: boolean;
  readonly exhaustive?: true;
}

export function registerSourceMatrix(routes: readonly MatrixRoute[], select: (route: MatrixRoute) => SourceSelection): void {
  for (const route of routes) registerRoute(route, select(route));
}

export type Publication = readonly [input: string | readonly string[], expected: string];

type SourceCase = Readonly<{ cell: readonly string[]; publications: readonly Publication[] }> &
  (Readonly<{ skipped: true }> | Readonly<{ skipped?: false; input: Input }>);

export function* sourceMatrixCases(route: MatrixRoute, selection: SourceSelection): Generator<SourceCase> {
  const policy = EXPECTED[route.key];
  const written = route.written ?? policy.written;
  const forms = [...spellings(written), ...(route.rawColon ? [rawColonPercent] : [])];
  const wire = route.rawColon ? rawColonPercent : written[0] === 'form' ? form : written[0] === 'percent' ? percent : identity;
  const render = written.length === 0 ? identity : forms.at(-1)!;
  const selected = selection.allShapes ? shapes : shapes.filter(({ label }) =>
    label === 'escaped' || label === 'reference' || label === 'genuine scheme');
  for (const shape of selected) {
    const cell = [route.key, route.label, shape.label];
    if (shape.headerName !== undefined && (!isHeader(policy.grammar) || (route.envNames && shape.headerName === 'Proxy-Authorization'))) {
      yield { cell, publications: [], skipped: true };
      continue;
    }
    // Exercise HTTP's first-word grammar, the genuine-scheme branch, and category-name exemptions.
    const nameType = !route.envNames && (shape.label === 'genuine scheme' || shape.headerName !== undefined) ? 'authorization'
      : shape.label === 'credential-named default' || shape.constituent !== undefined && !route.envNames ? 'metadata' : 'credential';
    const name = route.envNames
      ? shape.headerName === 'Authorization' ? 'AUTHORIZATION' : nameType === 'metadata' ? 'FIXTURE_REGION' : 'FIXTURE_TOKEN'
      : nameType === 'authorization' ? shape.headerName ?? 'Authorization' : nameType === 'metadata' ? 'X-Trace-Id' : 'X-Auth-Mode';
    const text = route.wrapper?.(shape.value) ?? shape.value;
    const expectedSpelling: D56Spelling[] = [];
    for (const span of expectedSpans(route, shape, text, nameType)) {
      for (const form of span.exact === undefined ? forms : [identity]) {
        const spelling = form(span.text);
        const token = span.token === undefined ? spelling : form(span.token);
        const start = spelling.lastIndexOf(token);
        expectedSpelling.push({ text: spelling, token: [start, start + token.length],
          exactLength: span.token !== undefined || span.exact === undefined ? token.length : form(span.exact).length });
      }
    }

    // These fixtures use a Rama-admitted HTTP authority. The password it sees is already in its final spelling.
    const literal = route.key === 'proxyPassword' && EXPECTED.proxyBasic.sites.includes(route.label) ? wire(text)
      : route.key === 'dotenvPercentConstituent' ? render(text) : undefined;
    if (literal !== undefined && literal.length >= policy.minimum && literal !== text) expectedSpelling.push({ text: literal });

    if (shape.constituent !== undefined && ['mcpEnvironmentHeader', 'modelEnvironmentHeader', 'otlpList'].includes(route.key)) {
      for (const form of forms) expectedSpelling.push({ text: form(shape.constituent) });
    }
    const messages: (string | readonly string[])[] = [];
    if (!selection.exhaustive && selection.allCuts && shape.label === 'escaped' && expectedSpelling.length > 0) {
      const { text: exact, token: [, end] = [0, text.length], exactLength = text.length } = expectedSpelling[0]!;
      messages.push(exact.slice(end - Math.ceil(exactLength / 2)) + ' next line');
    }
    if (route.echo) messages.push('Published: ' + route.echo(render(text)) + '.');
    const excerpts = new Set([text, trimCredential(text)]);
    if (shape.scheme) excerpts.add(shape.scheme);
    if (shape.token) excerpts.add(shape.token);
    if (shape.fallback) excerpts.add(shape.fallback);
    if (shape.reference) excerpts.add(shape.reference);
    if (shape.constituent) excerpts.add(shape.constituent);
    const probeForms = selection.exhaustive ? forms : [...new Set([identity, forms.at(-1)!])];
    const probes = new Set([...excerpts].flatMap((excerpt) => probeForms.map((form) => form(excerpt))));
    if (render(text) !== text && render(text).includes('\\')) probes.add(render(text).replaceAll('\\', '\\\\'));
    for (const value of probes) {
      messages.push(`Published: ${value}.`);
      const expectedToken = expectedSpelling.find(({ text }) => text === value)?.token ?? [0, value.length];
      const wholeHalf = Math.ceil(value.length / 2);
      const tokenHalf = expectedToken[0] + Math.ceil((expectedToken[1] - expectedToken[0]) / 2);
      for (const boundary of new Set([wholeHalf, tokenHalf])) {
        const offsets = selection.allCuts ? [Math.max(1, boundary - 1), boundary, Math.min(value.length, boundary + 1)] : [boundary];
        for (const offset of new Set(offsets)) {
          const prefix = value.slice(0, offset);
          messages.push('Published: ' + prefix, 'Published: ' + prefix + '!', ['Published: ' + prefix, value.slice(offset) + '.']);
        }
      }
    }
    const input = { name, text, render, wire,
      ...(shape.constituent === undefined ? {} : { constituent: shape.constituent }),
      ...(shape.scheme === undefined ? {} : { scheme: shape.scheme }),
    };
    const publications = messages.map((message): Publication => [message, d56ReferenceSpans((typeof message === 'string' ? [message] : message)
      .map((part) => ({ value: 0, text: part })), expectedSpelling).stream]);
    yield { cell, input, publications };
  }
}

function registerRoute(route: MatrixRoute, selection: SourceSelection): void {
  test(`credential source ${route.key} via ${route.label}`, async (t) => {
    for (const planned of sourceMatrixCases(route, selection)) {
      const { cell, publications } = planned;
      if (planned.skipped) {
        logCredentialCases('source', cell, [], true);
        continue;
      }
      const fixture = await route.build(t, planned.input);
      const published = await publishedMessageBatch(fixture.config, fixture.env, publications.map(([message]) => message), fixture.origins, fixture.extra);
      assert.equal(published.length, publications.length, cell[2]);
      for (const [index, [message, expected]] of publications.entries()) {
        assert.equal(published[index], expected, `${cell[2]} with ${JSON.stringify(message)}`);
      }
      logCredentialCases('source', cell, publications);
    }
  });
}
