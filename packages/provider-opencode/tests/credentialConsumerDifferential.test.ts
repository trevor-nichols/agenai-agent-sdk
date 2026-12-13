import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { openCodeEnvironmentCredentials } from '../src/node/ambient/environment.js';
import { consumers, type Consumers } from './support/credentialConsumers.js';

test('OTLP values and written spans agree with the bundled header consumers', { skip: !consumers }, async () => {
  assert.ok(consumers);
  const oracle: Consumers = consumers;
  const rows = [
    { text: 'X-Key=test-value-0000%2Fvalue;note=%20property', written: 'test-value-0000%2Fvalue' },
    { text: 'X-Key=  test-value-0000%zz,X%zz-Key=test-value-0000-malformed-name' },
    { text: 'X-Key=test-value-0000-first,X-Key=test-value-0000-last' },
    { text: 'X-Key=test-value-0000-accepted,X-Key=test-value-0000%zz' },
    { text: 'X-Key=test-value-0000%3Dvalue=tail;note=%zz', written: 'test-value-0000%3Dvalue=tail' },
    { text: 'X-Key=test-value-0000%2Fshared-span', written: 'test-value-0000%2Fshared-span' },
    { text: 'X-Key=test-value-0000%zz,X-Key' },
    { text: 'X-Key=test-value-0000%zz,X-Key=' },
    { text: 'X-Key=test-value-0000%2Flast,X-Key', written: 'test-value-0000%2Flast' },
    { text: 'X-Key=test-value-0000-first,X%2DKey=test-value-0000%2Flast', written: 'test-value-0000%2Flast' },
  ];
  for (const variable of ['OTEL_EXPORTER_OTLP_HEADERS', 'OTEL_EXPORTER_OTLP_TRACES_HEADERS',
    'OTEL_EXPORTER_OTLP_METRICS_HEADERS', 'OTEL_EXPORTER_OTLP_LOGS_HEADERS']) {
    for (const { text, written } of rows) {
      const parsed = Object.entries(oracle.parseOtlp(text));
      const raw = variable === 'OTEL_EXPORTER_OTLP_HEADERS' ? Object.entries(oracle.rawOtlp(text))
        .flatMap(([name, value]) => value ? [[value === written ? 'X-Key' : name, value]] : []) : [];
      const spans = written ? [['X-Key', written]] : [];
      const expected = new Set([...parsed, ...raw, ...spans].map((entry) => JSON.stringify(entry)));
      const { observations } = await openCodeEnvironmentCredentials({ cwd: tmpdir(), env: { [variable]: text } });
      const actual = observations.flatMap((observation) => observation.source === 'otlpHeader'
        ? [observation.value, ...observation.spellings?.map((form) => form.text) ?? []]
          .map((value) => JSON.stringify([observation.entry.name, value])) : []);
      assert.deepEqual(new Set(actual), expected, `${variable}: ${text}`);
    }
  }
});

test('Claude custom headers agree with the bundled request builder', { skip: !consumers }, async () => {
  assert.ok(consumers);
  const oracle: Consumers = consumers;
  for (const headers of [
    'X-Key: test-value-0000-first\nX-Key: test-value-0000-last',
    'X-Key: test-value-0000-first\r\nX-Key:\r\nX-Other-Key: test-value-0000-last',
    'X-Key: test-value-0000-first\nX-Key\nx-key: test-value-0000-distinct',
  ]) {
    const expected = Object.entries(oracle.parseClaudeHeaders(headers)).filter(([, value]) => value);
    const { observations } = await openCodeEnvironmentCredentials({ cwd: tmpdir(), env: { ANTHROPIC_CUSTOM_HEADERS: headers } });
    assert.deepEqual(observations.flatMap((observation) => observation.source === 'anthropicHeader'
      ? [[observation.entry.name, observation.value]] : []), expected);
  }
});

test('Claude host documents agree with the bundled reader schema', { skip: !consumers }, async () => {
  assert.ok(consumers);
  const oracle: Consumers = consumers;
  const cwd = mkdtempSync(join(tmpdir(), 'opencode-consumer-host-'));
  const path = join(cwd, 'host.json');
  const value = 'test-value-0000-host';
  const valid = { env: { ANTHROPIC_AUTH_TOKEN: value }, pid: process.pid, procStart: '1', expiresAt: null };
  try {
    for (const [text, accepted] of [
      [JSON.stringify(valid), true],
      [JSON.stringify(valid) + ' trailing text', false],
      [JSON.stringify({ ...valid, pid: 'invalid' }), false],
      [JSON.stringify({ ...valid, procStart: 'invalid' }), false],
      [JSON.stringify({ ...valid, env: { ...valid.env, INVALID_FIELD: 1 } }), false],
    ] as const) {
      writeFileSync(path, text, { mode: 0o600 });
      const native = oracle.parseClaudeHostDocument(text);
      assert.equal(native?.ANTHROPIC_AUTH_TOKEN, accepted ? value : undefined);
      const env = { CLAUDE_CODE_HOST_CREDS_FILE: path, CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: '1' };
      const { observations } = await openCodeEnvironmentCredentials({ cwd, env });
      assert.deepEqual(observations.flatMap((observation) => observation.source === 'hostCredential' ? [observation.value] : []),
        native ? [native.ANTHROPIC_AUTH_TOKEN] : []);
      assert.equal(observations.some((observation) => observation.source === 'libraryCredentialFile'), false);
    }
  } finally {
    rmSync(cwd, { force: true, recursive: true });
  }
});
