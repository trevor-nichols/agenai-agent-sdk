import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test from 'node:test';

import { publishedMessageBatch } from './support/credentialReferenceSources.js';

const variables = ['OTEL_EXPORTER_OTLP_HEADERS', 'OTEL_EXPORTER_OTLP_TRACES_HEADERS', 'OTEL_EXPORTER_OTLP_METRICS_HEADERS', 'OTEL_EXPORTER_OTLP_LOGS_HEADERS'];
const body = 'test-value-0000-label';
const message = (text: string) => 'Memo=' + text + '.';

for (const variable of variables) {
  test(`${variable} discards empty HTTP names and keeps the original right-hand side on a bad escape`, async () => {
    const fallback = '  test-value-0001%QZend';
    const invalidUtf8 = '  test-value-0002%FFend';
    const ordinary = 'test-value-0003';
    const input = `=${ordinary},x-api-key= ${body}%20end,x-fixture-key=${fallback},x-source-key=${invalidUtf8}`;
    assert.deepEqual(await publishedMessageBatch({}, { [variable]: input },
      [message(ordinary), message(body + ' end'), message(fallback), message(invalidUtf8)]),
    [message(ordinary), 'Memo=[REDACTED].', 'Memo=[REDACTED].', 'Memo=[REDACTED].']);
  });
}
