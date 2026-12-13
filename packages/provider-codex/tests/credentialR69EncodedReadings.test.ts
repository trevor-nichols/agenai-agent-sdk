import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';

import { publishedMessageBatch } from './support/credentialReferenceSources.js';
import { CREDENTIAL_MATRIX_ROUTES } from './support/credentialSourceFixtures.js';
import { layers } from './support/redactedLayerReplay.js';

const body = 'test-value-0000/body';
const exact = '\u00a0' + body + '\u00a0';
const mark = '<[REDACTED]>';
const wrap = (values: readonly string[]) => values.map((value) => '<' + value + '>');

for (const label of ['catalog URL query', 'catalog URL password', 'environments URL password', 'HTTPS_PROXY',
  'OTEL_EXPORTER_OTLP_HEADERS', 'OTEL_EXPORTER_OTLP_TRACES_HEADERS', 'OTEL_EXPORTER_OTLP_METRICS_HEADERS', 'OTEL_EXPORTER_OTLP_LOGS_HEADERS']) {
  test(label + ' protects the exact encoded value and the decoded trim', async (t) => {
    const route = CREDENTIAL_MATRIX_ROUTES.find((entry) => entry.label === label);
    assert.ok(route, label);
    const fixture = await route.build(t, { name: 'X-Api-Key', text: exact, wire: encodeURIComponent, render: encodeURIComponent });
    const encodedTrim = encodeURIComponent(body);
    const probes = wrap([exact, body, encodeURIComponent(exact), encodedTrim]);
    assert.deepEqual(await publishedMessageBatch(fixture.config, fixture.env, probes, fixture.origins, fixture.extra),
      [mark, mark, mark, '<' + encodedTrim + '>']);
  });
}

test('Google account encodings protect the exact JSON spelling without constructing a Basic pair', async (t) => {
  const value = ' ' + body + ' ';
  const raw = '\\u0020test-value-0000\\/body\\u0020';
  const home = await layers(t, { 'account.json': '{"type":"authorized_user","client_id":"fixture",' +
    '"client_secret":"' + raw + '","refresh_token":"test-value-0001"}' });
  const trimmedRaw = 'test-value-0000\\/body';
  assert.deepEqual(await publishedMessageBatch({}, { HOME: home, CODEX_HOME: join(home, '.codex'),
    GOOGLE_APPLICATION_CREDENTIALS: join(home, 'account.json') }, wrap([value, body, raw, trimmedRaw, 'QTpx'])),
  [mark, mark, mark, '<' + trimmedRaw + '>', '<QTpx>']);
});
