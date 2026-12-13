// ------------------------------------------------------------------------------------------------
//                queuedRequestAdmission.test.ts - Opted-in admission when the ACP writer enters stdin
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { PassThrough, Writable } from 'node:stream';
import test from 'node:test';
import { createAcpClient } from '../src/index.js';

for (const outcome of ['refused', 'expired'] as const) {
  test(`an opted-in ACP request ${outcome} while queued sends no frame and leaves the connection usable`, async (t) => {
    const stdout = new PassThrough();
    const blocked = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const methods: string[] = [];
    const stages: string[] = [];
    const error = new Error('The native state changed.');
    const client = createAcpClient({ stdout, stdin: new Writable({ write(chunk, _encoding, callback) {
      const message = JSON.parse(String(chunk));
      methods.push(message.method);
      if (message.method === 'session/cancel') {
        blocked.resolve();
        void release.promise.then(() => callback());
        return;
      }
      callback();
      if (message.id !== undefined) stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: {} })}\n`);
    } }) });
    t.after(async () => { release.resolve(); await client.dispose(); });
    const earlier = client.notify('session/cancel', { sessionId: 'a-session' });
    await blocked.promise;
    const request = client.request('authenticate', { methodId: 'queued' }, {
      timeoutMs: outcome === 'expired' ? 30 : 1_000,
      onRequestDispatch() { stages.push('queued'); },
      onBeforeWrite() { stages.push('writer entered'); throw error; },
    });
    const rejected = assert.rejects(request, (value) => outcome === 'refused' ? value === error
      : value instanceof Error && 'reasonCode' in value && value.reasonCode === 'acp_request_deadline_exceeded');
    assert.deepEqual(stages, ['queued']);
    if (outcome === 'expired') await rejected;
    release.resolve();
    await earlier;
    await rejected;
    assert.deepEqual(await client.request('authenticate', { methodId: 'next' }), {});
    assert.deepEqual(methods, ['session/cancel', 'authenticate']);
    assert.deepEqual(stages, outcome === 'refused' ? ['queued', 'writer entered'] : ['queued']);
  });
}
