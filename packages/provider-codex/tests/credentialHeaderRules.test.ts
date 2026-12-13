// ------------------------------------------------------------------------------------------------
//                credentialHeaderRules.test.ts - Item 6 header learning and D56 cut boundaries through the public driver
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';

import { publishedMessages, SOURCES } from './support/credentialReferenceSources.js';
import { AGENT_MCP_SCHEMA, AGENT_PLUGIN_SCHEMA, pluginHome } from './support/pluginHome.js';
import { layers, masked } from './support/redactedLayerReplay.js';

type Headers = Record<string, string>;
type Placed = { config: Record<string, unknown>; env: Record<string, string>; origins?: Record<string, unknown> };
type Place = (headers: Headers, t: test.TestContext) => Placed | Promise<Placed>;
type NamedPlace = [label: string, place: Place, httpHeader?: boolean];

const R = '[REDACTED]';
const url = 'https://census.example.com';
const provider = (fields: object) => ({ model_providers: { headers: { name: 'Headers', base_url: url, ...fields } } });
const mcp = (fields: object) => ({ mcp_servers: { headers: { url, ...fields } } });
const exporter = (stage: string, transport: string, headers: Headers) => ({ otel: { [stage]: { [transport]: { endpoint: url, headers } } } });
const wire = (headers: Headers) => Object.entries(headers).map(([name, value]) => `${name}=${encodeURIComponent(value)}`).join(',');
const inheritedOtlpList = (list: string): Placed => ({ config: {}, env: { OTEL_EXPORTER_OTLP_HEADERS: list } });
const configuredOtlpList = async (list: string, t: test.TestContext): Promise<Placed> => {
  const home = await layers(t, { '.codex/.env': `OTEL_EXPORTER_OTLP_HEADERS='${list}'\n` });
  return { config: {}, env: { HOME: home, CODEX_HOME: join(home, '.codex') } };
};
const inheritedOtlp: Place = (headers) => inheritedOtlpList(wire(headers));
const configuredOtlp: Place = (headers, t) => configuredOtlpList(wire(headers), t);

async function pluginHeaders(t: test.TestContext, format: 'codex' | 'agent', headers: Headers, encode = JSON.stringify): Promise<Placed> {
  const files = format === 'codex' ? {
    '.codex-plugin/plugin.json': { name: 'headers', version: '0.1.0' },
    '.mcp.json': encode({ mcpServers: { refs: { url, http_headers: headers } } }),
  } : {
    'plugin.json': { $schema: AGENT_PLUGIN_SCHEMA, name: 'headers', version: '0.1.0' },
    'mcp.json': encode({ $schema: AGENT_MCP_SCHEMA, mcpServers: { refs: { type: 'streamable-http', url, headers } } }),
  };
  const home = await pluginHome(t, { headers: files });
  return { config: home.config, env: { HOME: home.home, CODEX_HOME: home.codexHome } };
}

const CONFIGURED: NamedPlace[] = [
  ...SOURCES.filter(({ id }) => ['M', 'P', 'Q', 'E', 'U'].some((prefix) => id.startsWith(`${prefix} `)))
    .map(({ id, build }): NamedPlace => [id, (headers, t) => build(Object.entries(headers), t), /^[MPU] /u.test(id)]),
  ['Codex plugin http_headers', (headers, t) => pluginHeaders(t, 'codex', headers)],
  ['Agent plugin headers', (headers, t) => pluginHeaders(t, 'agent', headers)],
  ...['exporter', 'trace_exporter', 'metrics_exporter'].flatMap((stage) => ['otlp-http', 'otlp-grpc'].map((transport): [string, Place] =>
    [`${stage} ${transport}`, (headers) => ({ config: exporter(stage, transport, headers), env: {} })])),
  ['masked config.toml exporter headers', async (headers, t) => {
    const table = Object.entries(headers).map(([key, value]) => `${key} = ${JSON.stringify(value)}`).join('\n');
    const root = await layers(t, { 'config.toml': `[otel.exporter.otlp-http.headers]\n${table}\n` });
    const name = { type: 'user', file: join(root, 'config.toml'), profile: null };
    const origins = Object.fromEntries(Object.keys(headers).map((key) => [`otel.exporter.otlp-http.headers.${key}`, { name, version: 'sha256:0' }]));
    return { config: exporter('exporter', 'otlp-http', masked(headers)), env: {}, origins };
  }],
  ['inherited OTLP header list', inheritedOtlp],
  ['configured OTLP header list', configuredOtlp],
];
const FILLED: [string, Place][] = [
  ...[provider, mcp].map((config, index): [string, Place] => [
    `${index === 0 ? 'model provider' : 'MCP'} env_http_headers`, (headers) => {
      const entries = Object.entries(headers).map(([name, value], at) => ({ name, variable: `HEADER_VALUE_${at}`, value }));
      return { config: config({ env_http_headers: Object.fromEntries(entries.map(({ name, variable }) => [name, variable])) }),
        env: Object.fromEntries(entries.map(({ variable, value }) => [variable, value])) };
    },
  ]),
];

async function messages({ config, env, origins }: Placed, texts: readonly string[]) {
  return publishedMessages(config, env, texts, origins);
}

for (const [name, place, httpHeader = true] of CONFIGURED) {
  test(`${name} settles reference runs and bare scheme defaults in both authorization-named entries`, async (t) => {
    const first = 'test-value-0000-reference-a';
    const second = 'test-value-0000-reference-b';
    const examples = [
      ['Negotiate ${A} ${B}', 'Bot ${B}\t${A}', true, httpHeader],
      ['SCRAM-SHA-256\t${X:-${A} ${B}}', 'Negotiate ${X:-${NODE_REPL_AUTH_TOKEN}\t${OPENAI_API_KEY}}', true, true],
      ['Negotiate ${A} literal ${B}', 'Negotiate ${A} ${X:-literal-word}', false, false],
      ['prefix ${X:-Negotiate}', 'prefix ${X:-Signature}', false, false],
      ['SharedKey ${A} ${B}', 'test-value-0000-first ${B} ${A}', false, false],
    ] as const;
    const results = [];
    for (const [authorization, proxy, authorizationVisible, proxyVisible] of examples) {
      const placed = await place({ Authorization: authorization, 'Proxy-Authorization': proxy }, t);
      const input = `Headers ${authorization} | ${proxy}. Use Negotiate and Signature. Values: ${first} | ${second}. First words: SharedKey | test-value-0000-first.`;
      const expected = `Headers ${authorizationVisible ? authorization : R} | ${proxyVisible ? proxy : R}. Use Negotiate and Signature. Values: ${R} | ${R}. First words: ${httpHeader && authorization.startsWith('SharedKey') ? `${R} | ${R}` : 'SharedKey | test-value-0000-first'}.`;
      const env = { ...placed.env, OPENAI_API_KEY: first, NODE_REPL_AUTH_TOKEN: second };
      const [actual] = await messages({ ...placed, env }, [input]);
      if (actual !== expected) results.push({ authorization, proxy, expected, actual });
    }
    assert.deepEqual(results, []);
  });

  test(`${name} protects a credential-named variable's default under a version header`, async (t) => {
    const secret = 'test-value-0000-x';
    const mixed = 'prefix-${API_KEY:-' + secret + '}';
    const ordinary = 'test-value-0000-version';
    const location = '/fixture/keys/test-value-0000-path';
    const placed = await place({
      'X-Release-Version': mixed,
      'X-Bare-Version': '${API_KEY}',
      'X-Ordinary-Version': 'prefix-${BUILD_VERSION:-' + ordinary + '}',
      'X-Location-Version': 'prefix-${API_KEY_FILE:-' + location + '}',
    }, t);
    const input = [`Show ${secret}.`, `Show ${mixed}.`, 'Show ${API_KEY}.', `Show ${ordinary} and ${location}.`];
    assert.deepEqual(await messages(placed, input), [`Show ${R}.`, 'Show prefix-${API_KEY:-' + R + '}.', input[2], input[3]]);
  });
}

for (const [name, place, httpHeader = true] of [...CONFIGURED, ...FILLED]) {
  test(`${name} applies the genuine and single-token branches independently`, async (t) => {
    const headers: Headers = { Authorization: 'ApiKey authword', 'Proxy-Authorization': 'Api-Token proxword' };
    const input = ['authword', 'proxword'];
    const expected = httpHeader ? [R, R] : [...input];
    for (const [index, scheme] of ['Api-Token', 'api-token', 'Token', 'token', 'ApiKey', 'Api-Key'].entries()) {
      for (const [length, credentials] of [['short', true], ['short', false], ['long', true], ['long', false]] as const) {
        const suffix = `${index}-${length}-${credentials ? 'secret' : 'mode'}`;
        const word = scheme === 'Api-Token' && length === 'short' && credentials ? 'inventory'
          : length === 'short' ? `test-value-${index}${credentials ? 's' : 'm'}15` : `test-value-${index}${credentials ? 's' : 'm'}016`;
        const value = `${scheme} ${word}`;
        headers[`X-${credentials ? 'Auth' : 'Mode'}-${suffix.replace('-secret', '-s')}`] = value;
        if (credentials) {
          input.push(value);
          expected.push(R);
        }
        input.push(word);
        expected.push(length === 'long' && scheme !== scheme.toLowerCase() ? R : word);
      }
    }
    assert.deepEqual(await messages(await place(headers, t), [`Values: ${input.join(' | ')}.`]), [`Values: ${expected.join(' | ')}.`]);
  });

  test(`${name} counts the recorded token positions in padded Authorization values`, async (t) => {
    const padded = '  Signature\tkeyId=xx  ';
    const input = ['Show   Signature\tke', 'Show   Signature\tkeyI', 'Show Signature\tke', 'Show Signature\tkeyI',
      'Show token test', 'Show token test-'];
    const placed = await place({ Authorization: padded, 'X-Gateway-Auth': 'token test-value-0000x' }, t);
    assert.deepEqual(await messages(placed, input), [input[0], `Show ${R}`, input[2], `Show ${R}`, input[4], `Show ${R}`]);
  });
}

test('JSON header spellings preserve the decoded scheme split in Google stores and plugins', async (t) => {
  const encode = (body: unknown) => JSON.stringify(body)
    .replace('Signature keyId=xx', String.raw`Signature keyId=x\u0078`)
    .replace('Signature ab1XYZqz', String.raw`\u0053ignature ab\u0031XYZqz`);
  const headers = { Authorization: 'Signature keyId=xx', 'Proxy-Authorization': 'Signature ab1XYZqz' };
  const external = encode({ type: 'external_account', credential_source: { url, headers } });
  const home = await layers(t, {
    'external.json': external,
    '.config/gcloud/application_default_credentials.json': external,
  });
  const file = join(home, 'external.json');
  const isolated = join(home, 'isolated');
  const input = [
    'Show Signature ke', 'Show Signature keyI', String.raw`Show \u0053ignature ab\u00`, String.raw`Show \u0053ignature ab\u003`,
    String.raw`Show Signature keyId=x\u0078 and \u0053ignature ab\u0031XYZqz.`,
  ];
  const expected = [input[0], `Show ${R}`, input[2], `Show ${R}`, `Show ${R} and ${R}.`];
  const cases: [string, Placed][] = [
    ['default Google file', { config: {}, env: { HOME: home } }],
    ['Google environment path', { config: {}, env: { HOME: isolated, GOOGLE_APPLICATION_CREDENTIALS: file } }],
    ['Google override path', { config: {}, env: { HOME: isolated, CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE: file } }],
    ['configured Google file', { config: provider({ credential_file: file }), env: { HOME: isolated } }],
    ['Codex plugin', await pluginHeaders(t, 'codex', headers, encode)],
    ['Agent plugin', await pluginHeaders(t, 'agent', headers, encode)],
  ];
  const failures = [];
  for (const [source, placed] of cases) {
    const actual = await messages(placed, input);
    if (JSON.stringify(actual) !== JSON.stringify(expected)) failures.push({ source, actual });
  }
  assert.deepEqual(failures, [], JSON.stringify(expected));
});

for (const [source, place] of [['inherited', inheritedOtlp], ['configured', configuredOtlp]] as const) {
  test(`${source} OTLP headers protect decoded and percent-encoded tokens`, async (t) => {
    const value = 'test-value/0000+key';
    const encoded = encodeURIComponent(value);
    const placed = await place({ Authorization: `Signature ${value}`, 'Proxy-Authorization': 'Signature\tkeyId=xx' }, t);
    const input = [`Token ${value} or ${encoded}.`, 'Show Signature%09key', 'Show Signature%09keyId'];
    assert.deepEqual(await messages(placed, input), [`Token ${R} or ${R}.`, input[1], `Show ${R}`]);
  });
}


for (const [source, place] of [['inherited', inheritedOtlpList], ['configured', configuredOtlpList]] as const) {
  test(`${source} OTLP preserves a run inside the percent-encoded scheme word`, async (t) => {
    const placed = await place('Authorization=%53ignature%20Signatur', t);
    const input = ['Spell %53ignatur here.', 'Spell %53ignature%20Sig', 'Spell %53ignature%20Sign'];
    assert.deepEqual(await messages(placed, input), [input[0], input[1], `Spell ${R}`]);
  });
}

test('TOML and JSON headers protect the escaped token alone and keep the decoded scheme boundaries', async (t) => {
  const token = 'test-value-0000/alpha';
  const writtenToken = String.raw`test-value-0000\u002Falpha`;
  const authorization = `Signature ${token}`;
  const headers = { Authorization: authorization, 'Proxy-Authorization': 'Signature keyId=xx' };
  const encode = (body: unknown) => JSON.stringify(body).replace(token, writtenToken);
  const external = encode({ type: 'external_account', credential_source: { url, headers } });
  const exporterAuthorization = String.raw`\u0053ignature\u0020${writtenToken}`;
  const home = await layers(t, {
    'external.json': external,
    '.config/gcloud/application_default_credentials.json': external,
    '.codex/environments.toml': `[[environments]]\nid = "dev"\nprogram="fixture"\n[environments.env]\nAuthorization = "Signature ${writtenToken}"\n`
      + String.raw`Proxy-Authorization = "Signature keyId=x\u0078"` + '\n',
    'config.toml': `[otel.exporter.otlp-http.headers]\nAuthorization = "${exporterAuthorization}"\n`
      + String.raw`Proxy-Authorization = "\u0053ignature keyId=xx"` + '\n',
  });
  const isolated = join(home, 'isolated');
  const externalPath = join(home, 'external.json');
  const cases: [string, Placed][] = [
    ['environments.toml', { config: {}, env: { HOME: home, CODEX_HOME: join(home, '.codex') } }],
    ['masked exporter', { config: exporter('exporter', 'otlp-http', masked(headers)), env: { HOME: isolated },
      origins: { 'otel.exporter.otlp-http.headers.Authorization': { name: { type: 'user', file: join(home, 'config.toml'), profile: null }, version: 'sha256:0' } } }],
    ['default Google file', { config: {}, env: { HOME: home } }],
    ['Google environment path', { config: {}, env: { HOME: isolated, GOOGLE_APPLICATION_CREDENTIALS: externalPath } }],
    ['Google override path', { config: {}, env: { HOME: isolated, CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE: externalPath } }],
    ['configured Google file', { config: provider({ credential_file: externalPath }), env: { HOME: isolated } }],
    ['Codex plugin', await pluginHeaders(t, 'codex', headers, encode)],
    ['Agent plugin', await pluginHeaders(t, 'agent', headers, encode)],
  ];
  const ordinary = ['Show Signature ke', String.raw`Show \u0053ignature.`];
  const failures = [];
  for (const [source, placed] of cases) {
    const input = [`Show ${token}.`, `Show ${writtenToken}.`, ...ordinary];
    const expected = [`Show ${R}.`, `Show ${R}.`, ...ordinary];
    if (source === 'masked exporter') {
      input.push(`Show ${exporterAuthorization}.`);
      expected.push(`Show ${R}.`);
    }
    const actual = await messages(placed, input);
    if (JSON.stringify(actual) !== JSON.stringify(expected)) failures.push({ source, expected, actual });
  }
  assert.deepEqual(failures, []);
});

test('escaped public scheme words stay visible in scalar fields and mixed header defaults', async (t) => {
  const word = String.raw`N\u0065gotiate`;
  const secret = String.raw`test-value-0000\u002Fdefault`;
  const headers = {
    Authorization: 'prefix ${MODE:-Negotiate}',
    'X-Release-Version': 'prefix ${API_KEY:-test-value-0000/default}',
    'X-Alternate-Version': 'prefix ${BUILD_TOKEN:-Negotiate}',
  };
  const encode = (body: unknown) => JSON.stringify(body).replaceAll('Negotiate', word).replace('test-value-0000/default', secret);
  const files: [string, Record<string, string>][] = [
    ['auth.json', { '.codex/auth.json': `{"OPENAI_API_KEY":"${word}"}` }],
    ['environments.toml', { '.codex/environments.toml': `[[environments]]\nid = "dev"\nurl="wss://127.0.0.1:9"\nauth_bearer_token = "${word}"\n` }],
    ['Google ADC', { '.config/gcloud/application_default_credentials.json': `{"type":"authorized_user","refresh_token":"${word}"}` }],
    ['masked exporter', { '.codex/config.toml': `[otel.exporter.otlp-http.headers]\nAuthorization = "${word}"\n` }],
    ['Google mixed defaults', { '.config/gcloud/application_default_credentials.json': encode({ type: 'external_account', credential_source: { url, headers } }) }],
  ];
  const cases: [string, Placed, boolean][] = [];
  for (const [name, file] of files) {
    const home = await layers(t, file);
    const config = name === 'masked exporter' ? exporter('exporter', 'otlp-http', masked({ Authorization: '' })) : {};
    cases.push([name, { config, env: { HOME: home, CODEX_HOME: join(home, '.codex') } }, name === 'Google mixed defaults']);
  }
  for (const format of ['codex', 'agent'] as const) cases.push([`${format} mixed defaults`, await pluginHeaders(t, format, headers, encode), true]);
  const failures = [];
  for (const [source, placed, mixed] of cases) {
    const input = ['Show Negotiate.', `Show ${word}.`];
    const expected = [...input];
    if (mixed) {
      input.push(`Show ${secret}.`, `Show prefix \${MODE:-${word}}.`);
      expected.push(`Show ${R}.`, `Show ${R}.`);
    }
    const actual = await messages(placed, input);
    if (JSON.stringify(actual) !== JSON.stringify(expected)) failures.push({ source, expected, actual });
  }
  assert.deepEqual(failures, []);
});

test('dotenv learns substitutions into a credential as raw, alongside the expanded value', async (t) => {
  const part = '${SOURCE:-test-value-0000-inner}';
  const home = await layers(t, { '.codex/.env': 'OPENAI_API_KEY=prefix-${PART}-suffix\nDESCRIPTION=prefix-${OTHER}-suffix\n' });
  const placed = { config: {}, env: { HOME: home, CODEX_HOME: join(home, '.codex'), PART: part, OTHER: 'test-value-0000-ordinary' } };
  const input = [`Value prefix-${part}-suffix.`, `Value ${part}.`, 'Value test-value-0000-inner.', 'Value test-value-0000-ordinary.'];
  assert.deepEqual(await messages(placed, input), [`Value ${R}.`, `Value ${R}.`, input[2], input[3]]);
});
