// ------------------------------------------------------------------------------------------------
//                credentialDotenvSubstitutions.test.ts - Startup dotenv credentials in public assistant text
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';

import { publishedMessages } from './support/credentialReferenceSources.js';
import { layers } from './support/redactedLayerReplay.js';

async function dotenvHome(t: test.TestContext, lines: readonly string[]) {
  const home = await layers(t, { '.codex/.env': lines.join('\n') });
  return { HOME: home, CODEX_HOME: join(home, '.codex') };
}

test('the proxy password learns its dotenv constituents while the user and host stay public', async (t) => {
  const env = await dotenvHome(t, [
    'USER_PART=public-proxy-user',
    'PASSWORD_PART=test-value-0000-proxy',
    'HOST_PART=public-proxy.example',
    'USER_INFO=${USER_PART}:pre-${PASSWORD_PART}',
    'HTTPS_PROXY=http://${USER_INFO}@${HOST_PART}',
  ]);
  assert.deepEqual(await publishedMessages({}, env, [
    'Password: pre-test-value-0000-proxy here.',
    'Part: test-value-0000-proxy here.',
    'Username: public-proxy-user and host: public-proxy.example.',
  ]), [
    'Password: [REDACTED] here.',
    'Part: [REDACTED] here.',
    'Username: public-proxy-user and host: public-proxy.example.',
  ]);
});

for (const scheme of ['http://', '']) {
  test(`dotenv proxy userinfo with a path masks the password with ${scheme ? 'explicit' : 'implicit'} HTTP`, async (t) => {
    const env = await dotenvHome(t, [
      'PROXY_PART=test-value-0000%2Fproxy',
      'PATH_PART=public-proxy-route',
      'https_proxy=' + scheme + 'user:prefix-${PROXY_PART}@proxy.example/${PATH_PART}@example',
    ]);
    const messages = [
      'Password: prefix-test-value-0000/proxy here.',
      'Part: test-value-0000%2Fproxy here.',
      'Path: public-proxy-route here.',
    ];
    assert.deepEqual(await publishedMessages({}, env, messages), [
      'Password: [REDACTED] here.',
      'Part: [REDACTED] here.',
      'Path: public-proxy-route here.',
    ]);
  });
}

for (const variable of [
  'OTEL_EXPORTER_OTLP_HEADERS', 'OTEL_EXPORTER_OTLP_TRACES_HEADERS',
  'OTEL_EXPORTER_OTLP_METRICS_HEADERS', 'OTEL_EXPORTER_OTLP_LOGS_HEADERS',
]) {
  test(variable + ' learns only dotenv constituents filling credential headers', async (t) => {
    const env = await dotenvHome(t, [
      'SECRET_PART=test-value-0000-exporter',
      'TRACE_PART=public-trace-marker',
      'HEADER_LIST=x-api-key=prefix-${SECRET_PART}-public-trace-marker,x-trace-id=${TRACE_PART}',
      variable + '=${HEADER_LIST}',
    ]);
    assert.deepEqual(await publishedMessages({}, env, [
      'Header: prefix-test-value-0000-exporter-public-trace-marker here.',
      'Part: test-value-0000-exporter here.',
      'Trace: public-trace-marker here.',
    ]), [
      'Header: [REDACTED] here.',
      'Part: [REDACTED] here.',
      'Trace: public-trace-marker here.',
    ]);
  });
}

test('dotenv locates the protected token inside a percent-encoded OTLP header with a category name', async (t) => {
  const env = await dotenvHome(t, [
    'TOKEN_PART=test-value-0000-exporter-token',
    'OTEL_EXPORTER_OTLP_HEADERS=",x-trace-id= Bearer%20prefix%2D${TOKEN_PART}"',
  ]);
  assert.deepEqual(await publishedMessages({}, env, [
    'Header: Bearer prefix-test-value-0000-exporter-token here.',
    'Wire token: prefix%2Dtest-value-0000-exporter-token here.',
    'Part: test-value-0000-exporter-token here.',
  ]), [
    'Header: Bearer [REDACTED] here.',
    'Wire token: [REDACTED] here.',
    'Part: [REDACTED] here.',
  ]);
});

const envHeaders = { 'X-Auth-Token': 'BUILD_SETTING' };
for (const [source, config] of [
  ['MCP', { mcp_servers: { fixture: { url: 'http://127.0.0.1:9', env_http_headers: envHeaders } } }],
  ['model provider', { model_providers: { fixture: { name: 'Fixture', env_http_headers: envHeaders } } }],
] as const) {
  for (const [quote, expected] of [
    ["'", ['The manual prints [REDACTED] here.', 'The assembled value is test-value-0000-build-label.']],
    ['"', ['The manual prints ${ORDINARY_BUILD_LABEL} here.', 'The assembled value is [REDACTED].']],
  ] as const) {
    test(source + ' env_http_headers protects the bytes inside ' + quote + ' dotenv quotes after parsing', async (t) => {
      const env = await dotenvHome(t, [
        'ORDINARY_BUILD_LABEL=test-value-0000-build-label',
        'BUILD_SETTING=' + quote + '${ORDINARY_BUILD_LABEL}' + quote,
      ]);
      assert.deepEqual(await publishedMessages(config, env, [
        'The manual prints ${ORDINARY_BUILD_LABEL} here.',
        'The assembled value is test-value-0000-build-label.',
      ]), expected);
    });
  }
}
