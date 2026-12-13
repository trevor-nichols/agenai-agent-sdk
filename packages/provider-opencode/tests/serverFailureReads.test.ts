// ------------------------------------------------------------------------------------------------
//                serverFailureReads.test.ts - A configuration read that did not finish is late, its server's failure included (round 20 B)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import test from 'node:test';

import { createOpenCodeCredentialGuard } from '../src/node/credentials.js';
import { parseOpenCodeInstanceConfiguration } from '../src/node/instanceConfiguration.js';
import { createOpenCodeHttpClient } from '../src/node/transport/client.js';
import { timersDuring } from './support/timers.js';

/** A client reading `/api/config` through `fetch`, the guard holding output for it, and how often the read was reported late. */
function reading(fetch: typeof globalThis.fetch) {
  const credentials = createOpenCodeCredentialGuard(parseOpenCodeInstanceConfiguration({ credentials: 'harness-login', env: {} }), []);
  let late = 0;
  credentials.whenRefreshLate(() => { late += 1; });
  const client = createOpenCodeHttpClient({ origin: 'http://127.0.0.1:9', directory: tmpdir(), fetch, credentials });
  const read = client.request({ operation: 'config.get', method: 'GET', path: '/api/config' }).catch(() => undefined);
  return { credentials, client, read, late: () => late };
}

for (const [name, fetch] of [
  ['OpenCode refuses (503)', async () => new Response(JSON.stringify({ _tag: 'ServiceUnavailableError' }), { status: 503, headers: { 'content-type': 'application/json' } })],
  ['could not reach OpenCode, as when its server fails', async () => { throw new TypeError('fetch failed'); }],
] as const) {
  test(`a configuration read that ${name} did not finish: its output wait ends as it fails, reported late, and leaves no timer`, async () => {
    let ended = Number.POSITIVE_INFINITY;
    let late = 0;
    const { live } = await timersDuring(async () => {
      const reads = reading(fetch as typeof globalThis.fetch);
      await reads.read;
      const failed = performance.now();
      await reads.credentials.refreshed();
      ended = performance.now() - failed;
      late = reads.late();
      reads.client.dispose();
      reads.credentials.dispose();
    });
    assert.ok(ended < 100, `the wait lasted ${Math.round(ended)} ms past the failure`);
    assert.equal(late, 1);
    assert.deepEqual(live, []);
  });
}
