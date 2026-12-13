// ------------------------------------------------------------------------------------------------
//                credentialAuthorizationFirstWords.test.ts - An Authorization first word counts as a scheme only if genuine or short, at every header source - Dependencies: credentialReferenceSources, credentials
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test from 'node:test';

import { createCodexCredentialSet } from '../src/node/credentials.js';
import { published, SOURCES } from './support/credentialReferenceSources.js';

const R = '[REDACTED]';
const LONG = 'tv0000longliteral';

type Entries = readonly (readonly [string, string])[];
type Placed = { config: Record<string, unknown>; env: Record<string, string> };

/** Every header source, configured or filled from the environment, placing the same two headers. */
const HEADER_SOURCES: Readonly<Record<string, (entries: Entries, t: test.TestContext) => Promise<Placed>>> = {
  ...Object.fromEntries(SOURCES.filter(({ id }) => ['M', 'P', 'H', 'U'].includes(id[0]!)).map((source) => [source.id, source.build])),
  'O config.toml exporter headers': async (entries) => ({
    config: { otel: { trace_exporter: { 'otlp-http': { endpoint: 'https://otel.example.com', headers: Object.fromEntries(entries) } } } }, env: {},
  }),
  'V MCP env_http_headers': async (entries) => ({
    config: { mcp_servers: { census: { url: 'https://census.example.com/mcp', env_http_headers: Object.fromEntries(entries.map(([name], index) => [name, `CENSUS_HEADER_${index}`])) } } },
    env: Object.fromEntries(entries.map(([, value], index) => [`CENSUS_HEADER_${index}`, value])),
  }),
  'L OTEL_EXPORTER_OTLP_HEADERS': async (entries) => ({
    config: {}, env: { OTEL_EXPORTER_OTLP_HEADERS: entries.map(([name, value]) => `${name.toLowerCase()}=${encodeURIComponent(value)}`).join(',') },
  }),
};
/** Where Codex sends the value as it is: a reference in it is text, so no exemption applies. */
const FILLED = new Set(['V MCP env_http_headers']);

async function shown(t: test.TestContext, entries: Entries, text: string): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  for (const [id, place] of Object.entries(HEADER_SOURCES)) {
    const { config, env } = await place(entries, t);
    result[id] = await published(config, env, text);
  }
  return result;
}

test('a long first word that is no genuine scheme is a secret alone and no scheme: `<long literal> ${REF}` and `SharedKey ${X}` are protected whole, at every header source', { timeout: 120_000 }, async (t) => {
  const entries = [['Authorization', `${LONG} \${REF_AUTH_TAIL}`], ['Proxy-Authorization', 'SharedKey ${REF_SHARED}']] as const;
  const text = `Whole ${LONG} \${REF_AUTH_TAIL}; alone ${LONG}; whole SharedKey \${REF_SHARED}; alone SharedKey.`;
  const expected = `Whole ${R}; alone ${R}; whole ${R}; alone ${R}.`;
  const results = await shown(t, entries, text);
  assert.deepEqual(Object.entries(results).filter(([, published]) => published !== expected), []);
  assert.equal(Object.keys(results).length, 7);
});

test('a genuine scheme, or a first word shorter than 8 characters, followed only by a reference teaches nothing, at every configured header source', { timeout: 120_000 }, async (t) => {
  const entries = [['Authorization', 'Bot ${REF_BOT}'], ['Proxy-Authorization', 'Bearer ${REF_PROXY}']] as const;
  const text = 'Exempt Bot ${REF_BOT} and Bearer ${REF_PROXY}.';
  const results = await shown(t, entries, text);
  assert.deepEqual(Object.entries(results).filter(([id, published]) => !FILLED.has(id) && published !== text), []);
});

test('under D56 only a scheme that counts prefixes the value: a long first word gives no scheme pair, a short one does', () => {
  const credentials = createCodexCredentialSet({ env: { CENSUS_LONG: 'SharedKey acct:test-value-0000-filled', CENSUS_SHORT: 'Bot test-value-0000-filled-bot' } });
  credentials.learnConfiguration({ config: { mcp_servers: {
    literal: { url: 'https://census.example.com/a', http_headers: { Authorization: 'SharedKey acct:test-value-0000-literal', 'Proxy-Authorization': 'Bot test-value-0000-literal-bot' } },
    filled: { url: 'https://census.example.com/b', env_http_headers: { Authorization: 'CENSUS_LONG', 'Proxy-Authorization': 'CENSUS_SHORT' } },
  } } });
  const tokenOf = (value: string) => {
    const range = credentials.values().measuredSpans?.get(value)?.find(({ start }) => start !== 0);
    return range && value.slice(range.start, range.end);
  };
  assert.deepEqual(['SharedKey acct:test-value-0000-literal', 'SharedKey acct:test-value-0000-filled'].map((value) => tokenOf(value)), [undefined, undefined]);
  assert.deepEqual(['Bot test-value-0000-literal-bot', 'Bot test-value-0000-filled-bot'].map((value) => tokenOf(value)),
    ['test-value-0000-literal-bot', 'test-value-0000-filled-bot']);
  assert.ok(credentials.values().includes('SharedKey') && credentials.values().includes('acct:test-value-0000-literal'));
});

test('a long first word that is no genuine scheme is a secret alone before two literal tokens, while a genuine scheme of any length stays a public word, at every header source', { timeout: 120_000 }, async (t) => {
  const entries = [['Authorization', 'tv0000raw-first-0034 tok-a tok-b'], ['Proxy-Authorization', 'AWS4-HMAC-SHA256 Credential=tv0000-aws-credential-0034']] as const;
  const text = 'Alone tv0000raw-first-0034; AWS4-HMAC-SHA256, Signature and SCRAM-SHA-256 stay.';
  const expected = 'Alone [REDACTED]; AWS4-HMAC-SHA256, Signature and SCRAM-SHA-256 stay.';
  const results = await shown(t, entries, text);
  assert.deepEqual(Object.entries(results).filter(([, published]) => published !== expected), []);
});

test('under D56 a first word that is a reference counts as a scheme however long it is spelled: the literal token after it pairs with the value', () => {
  const value = '${AUTHORIZATION_SCHEME} test-value-0000-reference-scheme';
  const credentials = createCodexCredentialSet({ env: {} });
  credentials.learnConfiguration({ config: { mcp_servers: { literal: { url: 'https://census.example.com/a', http_headers: { Authorization: value } } } } });
  assert.deepEqual(credentials.values().measuredSpans?.get(value), [{ start: value.indexOf('test-value'), end: value.length }]);
});

test('a header made only of references teaches nothing at any configured source, however long its first reference is spelled', { timeout: 120_000 }, async (t) => {
  const entries = [['Authorization', '${AUTH_SCHEME} ${AUTH_TOKEN}'], ['Proxy-Authorization', '$AUTH_SCHEME $AUTH_TOKEN']] as const;
  const text = 'Configured ${AUTH_SCHEME} ${AUTH_TOKEN} and $AUTH_SCHEME $AUTH_TOKEN.';
  const results = await shown(t, entries, text);
  assert.deepEqual(Object.entries(results).filter(([id, published]) => !FILLED.has(id) && published !== text), []);
});

test('references only whitespace separates stay references under any credential name, in configured text', () => {
  const spaced = '${FIRST_REFERENCE} ${SECOND_REFERENCE}';
  const credentials = createCodexCredentialSet({ env: {} });
  credentials.learnConfiguration({ config: { mcp_servers: {
    stdio: { command: 'census-mcp', env: { DB_PASSWORD: spaced } },
    http: { url: 'https://census.example.com/mcp', http_headers: { 'X-Api-Key': spaced } },
  } } });
  assert.equal(credentials.replace(`password ${spaced}`), `password ${spaced}`);
});

test('a value Codex substitutes from its environment is raw: reference-shaped, it is learned whole, its token and long first word alone, where configured text of that shape teaches nothing', () => {
  const env = {
    MY_API_TOKEN: '$TV_0000_INHERITED_TOKEN', MCP_PROXY_AUTH: 'Bearer ${TV_0000_INHERITED_BEARER}',
    MCP_AUTH: '${TV_0000_INHERITED_SCHEME} tv0000-inherited-tail', MCP_BOT: 'Bot ${TV_0000_INHERITED_BOT}',
    OTEL_EXPORTER_OTLP_HEADERS: 'authorization=Bot%20%24%7BTV_0000_OTLP_REFERENCE%7D',
  };
  const credentials = createCodexCredentialSet({ env });
  credentials.learnConfiguration({ config: { mcp_servers: {
    filled: { url: 'https://census.example.com/filled', env_http_headers: { 'X-Api-Key': 'MY_API_TOKEN', 'Proxy-Authorization': 'MCP_PROXY_AUTH', Authorization: 'MCP_AUTH' } },
    bot: { url: 'https://census.example.com/bot', env_http_headers: { Authorization: 'MCP_BOT' } },
    literal: { url: 'https://census.example.com/literal', http_headers: { 'X-Api-Key': '$TV_0000_CONFIGURED_TOKEN', Authorization: 'Bearer ${TV_0000_CONFIGURED_BEARER}' } },
  } } });
  const shown = (text: string) => credentials.replace(text);
  assert.deepEqual([
    shown('header $TV_0000_INHERITED_TOKEN end'), shown('alone ${TV_0000_INHERITED_BEARER} end'), shown('first ${TV_0000_INHERITED_SCHEME} end'),
    shown('bot ${TV_0000_INHERITED_BOT} end'), shown('otlp ${TV_0000_OTLP_REFERENCE} end'),
    shown('configured $TV_0000_CONFIGURED_TOKEN and ${TV_0000_CONFIGURED_BEARER} end'),
  ], [
    'header [REDACTED] end', 'alone [REDACTED] end', 'first [REDACTED] end', 'bot [REDACTED] end',
    'otlp ${TV_0000_OTLP_REFERENCE} end', 'configured $TV_0000_CONFIGURED_TOKEN and ${TV_0000_CONFIGURED_BEARER} end',
  ]);
});

test('OTLP parses configured references in their wire and decoded spellings', async () => {
  for (const name of ['authorization', 'proxy-authorization']) {
    for (const value of ['${TEST_NAME_0000}', '$TEST_NAME_0000', '${TEST_A_0000} ${TEST_B_0000}', 'Bearer ${TEST_NAME_0000}', 'Bot ${TEST_NAME_0000}']) {
      const raw = encodeURIComponent(value);
      const text = `Example ${value} or ${raw}; ${value.split(' ').at(-1)}.`;
      assert.equal(await published({}, { OTEL_EXPORTER_OTLP_HEADERS: `${name}=${raw}` }, text), text);
    }
  }
});

test('a run inside the public Signature scheme stays in the published message', async () => {
  const config = { mcp_servers: { example: { url: 'http://127.0.0.1:9', http_headers: { Authorization: 'Signature keyId=xx' } } } };
  assert.equal(await published(config, {}, 'gnat landed.'), 'gnat landed.');
});

for (const name of ['Authorization', 'Proxy-Authorization']) {
  test(`${name} in OTLP protects Api-Token and both whole spellings while preserving the reference alone`, async () => {
    const reference = '${TEST_VALUE_0000}';
    const value = `Api-Token ${reference}`;
    const raw = encodeURIComponent(value);
    const text = `Header ${value} or ${raw}, first Api-Token, reference ${reference} or ${encodeURIComponent(reference)}.`;
    assert.equal(await published({}, { OTEL_EXPORTER_OTLP_HEADERS: `${name}=${raw}` }, text),
      `Header ${R} or ${R}, first ${R}, reference ${reference} or ${encodeURIComponent(reference)}.`);
  });

  test(`${name} treats Api-Token and its token as an opaque whole for D56 across header sources`, async (t) => {
    const text = 'n test-val.';
    const results = await shown(t, [[name, 'Api-Token test-value-0000x']], text);
    for (const [source, result] of Object.entries(results)) assert.equal(result, text, source);
  });
}

test('a substituted reference after a long first word is raw, while an OTLP header protects only its configured literals', async () => {
  const token = '${TEST_REFERENCE_0000}';
  const literal = 'test-value/0000';
  const spelling = 'test-value%2f0000';
  const first = 'SharedKey';
  const text = `Example ${first}, ${token}, ${literal} or ${spelling}.`;
  assert.equal(await published({}, { OTEL_EXPORTER_OTLP_HEADERS: `authorization=${first}%20${encodeURIComponent(token)},proxy-authorization=Bot%20${spelling}` }, text),
    `Example [REDACTED], ${token}, [REDACTED] or [REDACTED].`);
  const config = { mcp_servers: { example: { url: 'http://127.0.0.1:9', env_http_headers: { Authorization: 'HEADER_VALUE' } } } };
  assert.equal(await published(config, { HEADER_VALUE: `${first} ${token}` }, text),
    `Example [REDACTED], [REDACTED], ${literal} or ${spelling}.`);
});

test('a cut at half of an opaque X-Api-Key header masks its pending prefix', async () => {
  const config = { mcp_servers: { example: { url: 'http://127.0.0.1:9', http_headers: { 'X-Api-Key': 'api-token test-value-0000x' } } } };
  assert.equal(await published(config, {}, 'note: api-token te'), 'note: api-token te');
  assert.equal(await published(config, {}, 'note: api-token tes'), 'note: [REDACTED]');
});
