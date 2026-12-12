import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';

import { expectedValue } from './support/credentialOracle.js';
import type { CredentialMatrixScenario as Scenario } from './support/credentialSources.js';
import { escaped, httpHooks, json, loopback, plugin, publish, reported, server } from './support/credentialMatrixHarness.js';

const second = 'test-value-0001/part';
const fallback = 'test-default-0002/part';
const rawReference = '${MATRIX_UNSET:+' + fallback + '}';
type Protection = Parameters<typeof expectedValue>[0][number];

test('the matrix fixture publishes each native cut as its own item', async (t) => {
  const values = ['Test output one.', 'Test output two.', 'Test output three.'];
  assert.deepEqual(await publish(t, values, () => ({})), values);
});

for (const [name, scenario] of [
  ['project MCP', (key: string, value: string, written: string): Scenario => ({ servers: [reported(server(key, value))],
    projectFiles: { '.mcp.json': json({ mcpServers: { matrix: server(key, value) } }, value, written) } })],
  ['global MCP', (key: string, value: string, written: string): Scenario => ({ servers: [reported(server(key, value), 'user')],
    homeFiles: { '.claude/.claude.json': json({ mcpServers: { matrix: server(key, value) } }, value, written) } })],
  ['settings hook', (key: string, value: string, written: string): Scenario => {
    const effective = { hooks: httpHooks(key, value) };
    return { effective, homeFiles: { '.claude/settings.json': json(effective, value, written) } };
  }],
  ['settings custom', (key: string, value: string, written: string): Scenario => {
    const settings = { ANTHROPIC_CUSTOM_HEADERS: `${key}: ${value}` };
    return { settings, homeFiles: { '.claude/settings.json': json({ env: settings }, value, written) } };
  }],
  ['settings OTLP', (key: string, value: string, written: string): Scenario => {
    const settings = { OTEL_EXPORTER_OTLP_HEADERS: `${key}=${value}` };
    return { settings, homeFiles: { '.claude/settings.json': json({ env: settings }, value, written) } };
  }],
  ['Google URL source', (key: string, value: string, written: string, home: string): Scenario => ({ env: { GOOGLE_APPLICATION_CREDENTIALS: join(home, 'adc.json') },
    homeFiles: { 'adc.json': json({ type: 'external_account', audience: '//iam.googleapis.com/test', credential_source: server(key, value) }, value, written) } })],
] as const) {
  test(`${name} projects the whole and independent token from the same written header`, async (t) => {
    const token = second;
    const value = 'Signature ' + token;
    const written = escaped(value);
    const writtenToken = escaped(token);
    const protections: Protection[] = [token, writtenToken, { text: value, tokenStart: 10, tokenEnd: value.length },
      { text: written, tokenStart: 10, tokenEnd: written.length }];
    const probes = [`Use ${token} or ${writtenToken} here.`, `Use ${written} here.`, 'Show Signature test',
      'Show Signature test-value-0001', 'Show ' + written.slice(0, 10 + Math.ceil(writtenToken.length / 2))];
    assert.deepEqual(await publish(t, probes, (home) => scenario('Authorization', value, written, home)),
      probes.map((probe) => expectedValue(protections, probe)));
  });
}

test('OTLP uses the token occurrence after the scheme when projecting its spelling', async (t) => {
  const native = 'Spell %53ignatur in prose.';
  assert.deepEqual(await publish(t, [native], () => ({ env: { OTEL_EXPORTER_OTLP_HEADERS: 'Authorization=%53ignature%20Signatur' } })), [native]);
});

for (const source of ['report-only', 'changed definition', 'reported plugin option', 'reported sensitive plugin option'] as const) {
  test(`${source} keeps inserted reference-shaped bytes raw`, async (t) => {
    const mixed = 'prefix-' + rawReference + '-tail';
    const native = `Show ${mixed} beside ${fallback} here.`;
    const withOption = server('X-Auth-Token', 'prefix-${user_config.credential}-tail');
    const sent = server('X-Auth-Token', mixed);
    const probes = source.startsWith('reported') ? [native, `Use ${rawReference} here.`] : [native];
    const result = await publish(t, probes, () => {
      if (source.startsWith('reported')) return plugin(withOption, sent, source === 'reported sensitive plugin option');
      if (source === 'changed definition') return {
        projectFiles: { '.mcp.json': { mcpServers: { matrix: server('X-Auth-Token', 'updated-${MATRIX_VALUE}') } } },
        env: { MATRIX_VALUE: rawReference }, servers: [reported(sent)],
      };
      return { servers: [reported(sent, 'dynamic')] };
    });
    assert.deepEqual(result, [`Show [REDACTED] beside ${fallback} here.`,
      ...(source.startsWith('reported') ? ['Use [REDACTED] here.'] : [])]);
  });
}

const proxies = ['HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy', 'ALL_PROXY', 'all_proxy', 'grpc_proxy', 'CLAUDE_CODE_HTTPS_PROXY', 'CLAUDE_CODE_HTTP_PROXY'] as const;
for (const name of proxies) {
  test(`${name} protects a raw reference-shaped password in each URL spelling`, async (t) => {
    const password = '${MATRIX_UNSET:-' + fallback + '}';
    const encoded = encodeURIComponent(password);
    const probe = `Show ${password} and ${encoded} beside ${fallback} here.`;
    const result = await publish(t, [probe], () => ({ env: { [name]: loopback.replace('//', `//test-user:${encoded}@`) } }));
    assert.deepEqual(result, [`Show [REDACTED] and [REDACTED] beside ${fallback} here.`]);
  });
}

for (const [source, path, store] of [
  ['primaryApiKey', '.claude/.claude.json', (value: string) => ({ primaryApiKey: value })],
  ['clientSecret', '.claude/.credentials.json', (value: string) => ({ mcpOAuth: { matrix: { clientSecret: value } } })],
  ['accessToken', '.claude/.credentials.json', (value: string) => ({ claudeAiOauth: { accessToken: value } })],
] as const) {
  test(`${source} keeps a public scheme word in both settings spellings`, async (t) => {
    const ordinary = 'Spell Negotiate or N\\u0065gotiate here.';
    assert.deepEqual(await publish(t, [ordinary], () => ({ homeFiles: { [path]: json(store('Negotiate'), 'Negotiate', 'N\\u0065gotiate') } })), [ordinary]);
  });
  test(`${source} protects both spellings of the managed key or stored token`, async (t) => {
    const probe = `Use ${second} or ${escaped(second)} here.`;
    assert.deepEqual(await publish(t, [probe], () => ({ homeFiles: { [path]: json(store(second), second, escaped(second)) } })),
      ['Use [REDACTED] or [REDACTED] here.']);
  });
}

for (const [source, scenario] of [
  ['custom header', (key: string, value: string): Scenario => ({ env: { ANTHROPIC_CUSTOM_HEADERS: `${key}: ${value}` } })],
  ['OTLP header', (key: string, value: string): Scenario => ({ env: { OTEL_EXPORTER_OTLP_HEADERS: `${key}=${encodeURIComponent(value)}` } })],
  ['HTTP hook', (key: string, value: string): Scenario => ({ effective: { hooks: httpHooks(key, value) } })],
  ['Google header', (key: string, value: string, home: string): Scenario => ({ env: { GOOGLE_APPLICATION_CREDENTIALS: join(home, 'adc.json') },
    homeFiles: { 'adc.json': { type: 'external_account', audience: '//iam.googleapis.com/test', credential_source: server(key, value) } } })],
] as const) {
  test(`${source} protects a configured default by the credential name of its variable`, async (t) => {
    const native = `Use ${fallback} here.`;
    const template = 'prefix-${MATRIX_API_KEY:-' + fallback + '}';
    assert.deepEqual(await publish(t, [native], (home) => scenario('X-Release-Version', template, home)), ['Use [REDACTED] here.']);
  });
}

test('a native MCP expansion keeps the actual JSON spelling of its credential default', async (t) => {
  const value = 'Signature ${MATRIX_AUTH_TOKEN:-' + second + '}';
  const authored = server('Authorization', value);
  const sent = server('Authorization', 'Signature ' + second);
  const probes = [`Read ${second} and ${escaped(second)} here.`];
  assert.deepEqual(await publish(t, probes, () => ({
    projectFiles: { '.mcp.json': json({ mcpServers: { matrix: authored } }, value, escaped(value)) },
    servers: [reported(sent)],
  })), ['Read [REDACTED] and [REDACTED] here.']);
});

test('a JSON-escaped OTLP map projects the same token through both encodings', async (t) => {
  const token = 'test-value-0001/part';
  const onWire = 'test-value-0001%2fpart';
  const writtenToken = 'test-value-0001\\u00252fpart';
  const header = '%53ignature%20' + onWire;
  const writtenHeader = '%53ignature%20' + writtenToken;
  const settings = { OTEL_EXPORTER_OTLP_HEADERS: 'Authorization=' + header };
  const probes = [`Show ${token} or ${onWire} or ${writtenToken} here.`, `Show ${writtenHeader} here.`];
  assert.deepEqual(await publish(t, probes, () => ({
    settings, homeFiles: { '.claude/settings.json': json({ env: settings }, header, writtenHeader) },
  })), ['Show [REDACTED] or [REDACTED] or [REDACTED] here.', 'Show [REDACTED] here.']);
});

for (const name of ['Authorization', 'Proxy-Authorization']) {
  test(`${name} keeps HTTP first-word grammar at the eight-character floor`, async (t) => {
    assert.deepEqual(await publish(t, ['Check inventory here.'], () => ({
      env: { ANTHROPIC_CUSTOM_HEADERS: `${name}: ApiKey inventory` },
    })), ['Check [REDACTED] here.']);
  });
}

for (const scheme of ['Token', 'ApiKey', 'Api-Key', 'Api-Token']) {
  test(`${scheme} protects a 16-character token under a configuration-named header`, async (t) => {
    const token = 'test-value-0000x';
    const result = await publish(t, [`Release label ${token} is ready.`], () => ({
      env: { ANTHROPIC_CUSTOM_HEADERS: `X-Release-Version: ${scheme} ${token}` },
    }));
    assert.deepEqual(result, ['Release label [REDACTED] is ready.']);
  });
}

test('a stored MCP environment entry keeps the name that determines its scheme boundary', async (t) => {
  const token = 'test-value-0000';
  const prefix = 'Public prefix AWS4-HMAC-SHA256';
  const stored = { type: 'stdio', command: '/usr/bin/true', env: { MATRIX_TOKEN: 'AWS4-HMAC-SHA256 ' + token } };
  const sent = { type: 'stdio', command: '/usr/bin/true' };
  const result = await publish(t, [prefix, `Echo ${token} in text.`], () => ({
    projectFiles: { '.mcp.json': { mcpServers: { matrix: stored } } },
    servers: [reported(sent)],
  }));
  assert.deepEqual(result, [prefix, 'Echo [REDACTED] in text.']);
});
