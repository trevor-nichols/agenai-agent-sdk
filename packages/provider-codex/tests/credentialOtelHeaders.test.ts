// ------------------------------------------------------------------------------------------------
//                credentialOtelHeaders.test.ts - Every value Codex types RedactedString is a secret from 8 characters, a masked one read from its layer - Dependencies: redactedLayerReplay
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';

import { configRead, exporter, layers, masked, published } from './support/redactedLayerReplay.js';

test('an exporter header Codex masks is read from its config.toml: `x-honeycomb-team` is replaced, a short value such as `on` stays visible', async (t) => {
  const root = await layers(t, { 'codex/config.toml': [
    'model = "gpt-5"', '[otel]', 'environment = "census"', '[otel.exporter.otlp-http]', 'endpoint = "https://otel.example.com/v1"',
    'headers = { "x-honeycomb-team" = "test-value-0000-honeycomb-key", "x-honeycomb-dataset" = "on" }', '',
  ].join('\n') });
  const user = { type: 'user', file: join(root, 'codex/config.toml'), profile: null };
  const answer = configRead({ otel: { exporter: exporter('otlp-http', masked({ 'x-honeycomb-team': '', 'x-honeycomb-dataset': '' })) } }, {
    'otel.exporter.otlp-http.headers.x-honeycomb-team': user, 'otel.exporter.otlp-http.headers.x-honeycomb-dataset': user,
  });
  const text = 'Exporter note: team test-value-0000-honeycomb-key, and the dataset flag is on.';
  const shown = 'Exporter note: team [REDACTED], and the dataset flag is on.';

  const run = await published(answer, text);
  assert.deepEqual([run.streamed, run.completed, run.diagnostics], [[shown], [shown], []]);
  assert.ok(!run.callbacks.includes('test-value-0000-honeycomb-key'));
});

test('every TOML form a layer writes a header in is read, from user, system, project and managed layers, with the raw form an escape gives it', async (t) => {
  const root = await layers(t, {
    'user/config.toml': [
      '# OpenTelemetry', '[otel.trace_exporter.otlp-grpc.headers]', 'x-api-key = \'test-value-0000-literal-key\'',
      '"x-multi" = """', 'test-value-0000-\\', '    multiline-key"""', 'x-escaped = "test-value-0000-\\u0065scaped-key"  # comment', '',
    ].join('\n'),
    'etc/config.toml': 'otel.metrics_exporter.otlp-http.headers.x-system = "test-value-0000-system-key"\n',
    'repo/.codex/config.toml': '[[otel.ignored]]\nname = "x"\n[otel]\nexporter = { otlp-http = { endpoint = "https://otel.example.com", headers = { x-repo-auth = "test-value-0000-project-key" } } }\n',
    'managed/config.toml': '[otel.exporter.otlp-grpc]\nheaders = { "x.managed" = "test-value-0000-managed-key" }\n',
  });
  const read = configRead({ otel: {
    trace_exporter: exporter('otlp-grpc', masked({ 'x-api-key': '', 'x-multi': '', 'x-escaped': '' })),
    metrics_exporter: exporter('otlp-http', masked({ 'x-system': '' })),
    exporter: { ...exporter('otlp-http', masked({ 'x-repo-auth': '' })), ...exporter('otlp-grpc', masked({ 'x.managed': '' })) },
  } }, {
    'otel.trace_exporter.otlp-grpc.headers.x-api-key': { type: 'user', file: join(root, 'user/config.toml'), profile: null },
    'otel.trace_exporter.otlp-grpc.headers.x-multi': { type: 'user', file: join(root, 'user/config.toml'), profile: null },
    'otel.trace_exporter.otlp-grpc.headers.x-escaped': { type: 'user', file: join(root, 'user/config.toml'), profile: null },
    'otel.metrics_exporter.otlp-http.headers.x-system': { type: 'system', file: join(root, 'etc/config.toml') },
    'otel.exporter.otlp-http.headers.x-repo-auth': { type: 'project', dotCodexFolder: join(root, 'repo/.codex') },
    'otel.exporter.otlp-grpc.headers.x.managed': { type: 'legacyManagedConfigTomlFromFile', file: join(root, 'managed/config.toml') },
  });
  const values = ['test-value-0000-literal-key', 'test-value-0000-multiline-key', 'test-value-0000-escaped-key', 'test-value-0000-\\u0065scaped-key',
    'test-value-0000-system-key', 'test-value-0000-project-key', 'test-value-0000-managed-key'];
  const text = `Exporter note: ${values.join(', ')}.`;
  const shown = `Exporter note: ${values.map(() => '[REDACTED]').join(', ')}.`;

  const run = await published(read, text);
  assert.deepEqual([run.streamed, run.completed, run.diagnostics], [[shown], [shown], []]);
});

test('a masked header from a layer the provider cannot read leaves protection partial, and says why', async (t) => {
  const root = await layers(t, { 'bad/config.toml': '[otel.exporter.otlp-http\nheaders = { x-api-key = "test-value-0000-unparsed-key" }\n', 'empty/config.toml': 'model = "gpt-5"\n' });
  const text = 'Exporter note: test-value-0000-unparsed-key.';
  for (const origin of [
    undefined, { type: 'sessionFlags' }, { type: 'mdm', domain: 'com.openai.codex', key: 'config_toml_base64' },
    { type: 'enterpriseManaged', id: 'census', name: 'Census' }, { type: 'legacyManagedConfigTomlFromMdm' },
    { type: 'user', file: join(root, 'bad/config.toml'), profile: null }, { type: 'user', file: join(root, 'empty/config.toml'), profile: null },
    { type: 'system', file: join(root, 'missing/config.toml') },
  ]) {
    const read = configRead({ otel: { exporter: exporter('otlp-http', masked({ 'x-api-key': '' })) } },
      origin === undefined ? {} : { 'otel.exporter.otlp-http.headers.x-api-key': origin });
    const run = await published(read, text);
    assert.deepEqual([run.streamed, run.diagnostics], [[text], ['codex_configuration_credentials_untraced']], JSON.stringify(origin));
  }
});

test('every other value Codex types `RedactedString` and config/read shows is a secret from 8 characters, whatever its name', async () => {
  const read = configRead({
    otel: { exporter: exporter('otlp-http', { 'x-honeycomb-team': 'test-value-0000-clear-team', 'x-flag': 'on' }) },
    model_providers: {
      census: { name: 'Census', base_url: 'https://census.example.com/v1', model_catalog_url: 'https://census.example.com/models?k=test-value-0000-catalog',
        http_headers: { 'X-Team': 'test-value-0000-team-name', 'X-Flag': 'on' }, query_params: { tenant: 'test-value-0000-tenant', 'api-version': '2024-01' },
        auth: { command: 'census-token', args: ['--print', 'test-value-0000-auth-argument'] } },
      bedrock: { name: 'Bedrock', aws: {
        credential_export: { command: 'census-export', args: ['test-value-0000-export-argument'] },
        auth_refresh: { command: 'aws', args: ['--quiet', 'test-value-0000-refresh-argument'] },
      } },
    },
  });
  const secrets = ['test-value-0000-clear-team', 'https://census.example.com/models?k=test-value-0000-catalog', 'test-value-0000-team-name',
    'test-value-0000-tenant', 'test-value-0000-auth-argument', 'test-value-0000-export-argument', 'test-value-0000-refresh-argument'];
  const text = `Provider note: ${secrets.join(', ')}; flags on, 2024-01, --print and --quiet.`;
  const shown = `Provider note: ${secrets.map(() => '[REDACTED]').join(', ')}; flags on, 2024-01, --print and --quiet.`;

  const run = await published(read, text);
  assert.deepEqual([run.streamed, run.completed], [[shown], [shown]]);
  assert.ok(secrets.every((secret) => !run.callbacks.includes(secret)));
});
