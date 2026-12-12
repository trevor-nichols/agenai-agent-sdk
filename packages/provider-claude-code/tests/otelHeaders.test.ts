// ------------------------------------------------------------------------------------------------
//                otelHeaders.test.ts - The OTLP exporters' header maps are header maps (checklist 6)
// ------------------------------------------------------------------------------------------------
// Claude's bundled OpenTelemetry exporters send OTEL_EXPORTER_OTLP_HEADERS and each signal's
// OTEL_EXPORTER_OTLP_<SIGNAL>_HEADERS with every export (the otel.headers store pins their parser).
// Each pair is judged by the header-name rule, as OpenTelemetry parses it, whether the application's
// environment or Claude's settings `env` sets the map. Fake values only.

import assert from 'node:assert/strict';
import test from 'node:test';

import { claudeCodeLearnedText, claudeCodeOtelHeaderSecrets } from '../src/node/credentialVariables.js';
import { temporaryDirectory } from './support/harness.js';
import { ambientTurn, PLACEHOLDER } from './support/ambientTurns.js';

test('an OTLP header map is parsed as OpenTelemetry parses it, each pair judged by the header-name rule', () => {
  const cases: readonly (readonly [string, readonly string[]])[] = [
    ['Authorization=Bearer%20FAKE-otel-bearer-0001', ['FAKE-otel-bearer-0001', 'Bearer FAKE-otel-bearer-0001', 'Bearer%20FAKE-otel-bearer-0001']],
    ['api-key=FAKE%2Fotel%2Bkey-0002', ['FAKE/otel+key-0002', 'FAKE%2Fotel%2Bkey-0002']],
    ['Authorization=Bearer%20FAKE%2Bescaped-0003', ['FAKE+escaped-0003', 'Bearer FAKE+escaped-0003', 'Bearer%20FAKE%2Bescaped-0003', 'FAKE%2Bescaped-0003']],
    // In an Authorization header a first word of 8 or more that is no genuine scheme is none: the header is protected whole, the word
    // and what follows it each alone, as sent and as written.
    ['Authorization=SharedKey%20acct%3AFAKE-sig-0011', ['SharedKey acct:FAKE-sig-0011', 'SharedKey', 'acct:FAKE-sig-0011', 'SharedKey%20acct%3AFAKE-sig-0011',
      'acct%3AFAKE-sig-0011']],
    // Trimmed, cut at the first `;`, split at the first `=`.
    [' x-api-key = FAKE-trimmed-0004 ', ['FAKE-trimmed-0004']], ['x-team=platform-blue;metadata=FAKE-ignored-0005', ['platform-blue']],
    ['x-token=a=b=FAKE-equals-0006', ['a=b=FAKE-equals-0006']],
    // Dropped as OpenTelemetry drops them: no name, no value, an escape that does not decode; a category name is configuration.
    ['=FAKE-nameless-0007', []], ['x-api-key=', []], ['x-api-key=FAKE%E0%A4%A-0008', []], ['x-region=us-east-1', []], ['x-api-key=short', []],
  ];
  for (const [map, secrets] of cases) assert.deepEqual(claudeCodeOtelHeaderSecrets(map).map(claudeCodeLearnedText), secrets, map);
  assert.deepEqual(claudeCodeOtelHeaderSecrets('x-region=us-east-1,Authorization=Bearer FAKE-otel-bearer-0009,,x-api-key=FAKE-otel-key-0010').map(claudeCodeLearnedText),
    ['FAKE-otel-bearer-0009', 'Bearer FAKE-otel-bearer-0009', 'FAKE-otel-key-0010']);
});

test('the OTLP header maps Claude inherits have their secrets replaced, decoded and as written; a region stays', { timeout: 60_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  const text = 'bearer FAKE-otel-bearer-0011 logs FAKE/otel+logs-0012 written FAKE%2Fotel%2Blogs-0012 in us-east-1';
  const run = await ambientTurn(t, text, home, { OTEL_EXPORTER_OTLP_HEADERS: 'x-region=us-east-1,Authorization=Bearer%20FAKE-otel-bearer-0011',
    OTEL_EXPORTER_OTLP_LOGS_HEADERS: 'x-api-key=FAKE%2Fotel%2Blogs-0012' });
  assert.ok(run.text.includes(`bearer ${PLACEHOLDER} logs ${PLACEHOLDER} written ${PLACEHOLDER} in us-east-1`), run.text.slice(run.text.indexOf('bearer'), run.text.indexOf('bearer') + 120));
});

test('an OTLP header map in Claude\'s settings env has its secrets replaced', { timeout: 60_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  const run = await ambientTurn(t, 'traces FAKE-otel-traces-0013 metrics FAKE-otel-metrics-0014', home, {},
    { OTEL_EXPORTER_OTLP_TRACES_HEADERS: 'Authorization=Bearer FAKE-otel-traces-0013', OTEL_EXPORTER_OTLP_METRICS_HEADERS: 'x-honeycomb-team=FAKE-otel-metrics-0014' });
  assert.ok(run.text.includes(`traces ${PLACEHOLDER} metrics ${PLACEHOLDER}`), run.text.slice(run.text.indexOf('traces'), run.text.indexOf('traces') + 100));
});

const DEFAULT_VALUE = 'test-value-0000/fallback';
const MIXED_TEMPLATE = 'prefix-${TEST_CREDENTIAL:-' + DEFAULT_VALUE + '}-suffix';
const BARE_REFERENCE = '${TEST_CREDENTIAL}';

for (const [source, env, spellings] of [
  ['custom', { ANTHROPIC_CUSTOM_HEADERS: `X-Api-Key: ${MIXED_TEMPLATE}\nX-Other-Key: ${BARE_REFERENCE}` }, [DEFAULT_VALUE]],
  ['OTLP', { OTEL_EXPORTER_OTLP_HEADERS: 'X-Api-Key=' + encodeURIComponent(MIXED_TEMPLATE) + ',X-Other-Key=' + encodeURIComponent(BARE_REFERENCE) },
    [DEFAULT_VALUE, encodeURIComponent(DEFAULT_VALUE)]],
] as const) {
  test(`${source} headers protect the default inside mixed text and preserve a bare reference`, async (t) => {
    const home = await temporaryDirectory(t);
    const text = 'Use ' + spellings.join(' and ') + ' beside ' + BARE_REFERENCE + ' today.';
    const expected = 'Use ' + spellings.map(() => PLACEHOLDER).join(' and ') + ' beside ' + BARE_REFERENCE + ' today.';
    const run = await ambientTurn(t, text, home, env);
    assert.ok(run.text.includes(JSON.stringify(expected)), run.text);
  });
}

test('Claude’s global OTLP exporter protects a malformed percent value through its raw fallback', async (t) => {
  const home = await temporaryDirectory(t);
  const malformed = 'test-value-%E0%A4%A';
  const ignored = 'test-nameless-0000';
  const signalOnly = 'test-signal-%E0%A4%A';
  const run = await ambientTurn(t, `Echo <${malformed}> in prose beside <${ignored}> and <${signalOnly}>.`, home, {
    OTEL_EXPORTER_OTLP_HEADERS: ` =${ignored},X-Api-Key=  ${malformed}  `,
    OTEL_EXPORTER_OTLP_LOGS_HEADERS: `X-Api-Key=${signalOnly}`,
  });
  assert.ok(run.text.includes(JSON.stringify(`Echo <${PLACEHOLDER}> in prose beside <${ignored}> and <${signalOnly}>.`)), run.text);
});

for (const [variable, expectsFallback] of [
  ['OTEL_EXPORTER_OTLP_HEADERS', true], ['OTEL_EXPORTER_OTLP_TRACES_HEADERS', false],
  ['OTEL_EXPORTER_OTLP_METRICS_HEADERS', false], ['OTEL_EXPORTER_OTLP_LOGS_HEADERS', false],
] as const) {
  test(`${variable} decodes the value before properties and follows its own malformed-pair rule`, async (t) => {
    const value = 'test-value+0000';
    const malformed = 'test-value-%E0%A4%A';
    const property = 'test-property-%FF';
    const env = { [variable]: `X-Api-Key=${encodeURIComponent(value)};prop=${property},X-Alt-Key=${malformed}` };
    const run = await ambientTurn(t, `Echo <${value}> <${property}> <${malformed}>.`, await temporaryDirectory(t), env);
    const expected = `Echo <${PLACEHOLDER}> <${property}> <${expectsFallback ? PLACEHOLDER : malformed}>.`;
    assert.ok(run.text.includes(JSON.stringify(expected)), run.text);
  });
}
