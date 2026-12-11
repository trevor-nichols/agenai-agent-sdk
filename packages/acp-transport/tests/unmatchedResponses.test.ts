// ------------------------------------------------------------------------------------------------
//                unmatchedResponses.test.ts - Opt-in tolerance of responses to no pending request
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';

import {
  AcpClientError,
  AcpRequestError,
  createAcpClient,
  type AcpClientCloseResult,
  type AcpUnmatchedResponsePolicy,
} from '../src/index.js';
import { createAcpTestHarness, INITIALIZE_PARAMS, INITIALIZE_RESULT, withTestDeadline } from './harness.js';

async function fatalReason(closed: Promise<AcpClientCloseResult>): Promise<string | undefined> {
  const result = await withTestDeadline(closed, 1_000);
  assert.equal(result.kind, 'fatal');
  return result.error instanceof AcpClientError ? result.error.reasonCode : undefined;
}

/** Frames are handled in order, so a completed round trip proves every earlier frame was handled. */
async function roundTrip(harness: ReturnType<typeof createAcpTestHarness>): Promise<void> {
  const request = harness.client.request('initialize', INITIALIZE_PARAMS);
  const wire = await harness.nextOutbound();
  harness.send({ jsonrpc: '2.0', id: wire.id, result: INITIALIZE_RESULT });
  assert.deepEqual(await withTestDeadline(request, 1_000), INITIALIZE_RESULT);
}

test('ignored responses to requests never sent or already settled keep the connection and record only their shape', async (t) => {
  const harness = createAcpTestHarness({ unmatchedResponses: 'ignore', limits: { defaultRequestTimeoutMs: 10 } });
  t.after(() => harness.client.dispose());
  harness.stderr.write('grok: reloading skills\n');
  harness.send({ jsonrpc: '2.0', id: 'skills-reload', result: { skills: ['xai-secret-skill'] } });

  const late = harness.client.request('initialize', INITIALIZE_PARAMS);
  const lateWire = await harness.nextOutbound();
  await assert.rejects(withTestDeadline(late, 1_000), (error: unknown) => (
    error instanceof AcpRequestError && error.reasonCode === 'acp_request_deadline_exceeded'
  ));
  assert.equal((await harness.nextOutbound()).method, '$/cancel_request');
  harness.send({ jsonrpc: '2.0', id: lateWire.id, error: { code: -32800, message: 'Request cancelled' } });

  await roundTrip(harness);
  assert.deepEqual(harness.client.diagnostics(), [
    'grok: reloading skills',
    'acp_unmatched_response_ignored total=1 id=string outcome=result',
    'acp_unmatched_response_ignored total=2 id=number outcome=error',
  ]);
  await harness.client.dispose();
  assert.deepEqual(harness.client.diagnostics(), []);
});

test('ignored-response notes keep only the latest sixteen, whose total still counts every response', async (t) => {
  const harness = createAcpTestHarness({ unmatchedResponses: 'ignore' });
  t.after(() => harness.client.dispose());
  for (let index = 0; index < 20; index += 1) harness.send({ jsonrpc: '2.0', id: `stray-${index}`, result: {} });
  await roundTrip(harness);
  const notes = harness.client.diagnostics();
  assert.equal(notes.length, 16);
  assert.equal(notes[0], 'acp_unmatched_response_ignored total=5 id=string outcome=result');
  assert.equal(notes.at(-1), 'acp_unmatched_response_ignored total=20 id=string outcome=result');
});

test('ignored responses count toward the notification rate limit', async () => {
  const harness = createAcpTestHarness({
    unmatchedResponses: 'ignore', now: () => 1_000, limits: { maxNotificationsPerWindow: 2 },
  });
  for (let index = 0; index < 3; index += 1) harness.send({ jsonrpc: '2.0', id: index + 100, result: {} });
  assert.equal(await fatalReason(harness.client.closed), 'acp_notification_rate_exceeded');
});

test('a response colliding with a reverse request ID still fails closed when unmatched responses are ignored', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const harness = createAcpTestHarness({
    unmatchedResponses: 'ignore',
    limits: { shutdownDrainMs: 0 },
    reverseRequestHandlers: { 'fs/read_text_file': async () => { await gate; return { content: 'done' }; } },
  });
  harness.send({ jsonrpc: '2.0', id: 'same', method: 'fs/read_text_file', params: { sessionId: 's', path: '/workspace/a' } });
  harness.send({ jsonrpc: '2.0', id: 'same', result: {} });
  assert.equal(await fatalReason(harness.client.closed), 'acp_request_id_direction_collision');
  release();
});

test('invalid unmatched-response policies fail before acquiring stream resources', () => {
  for (const invalid of [null, '', 'drop', true, 1, {}]) {
    const stdout = new PassThrough();
    const stdin = new PassThrough();
    const stderr = new PassThrough();
    try {
      assert.throws(() => createAcpClient({ stdout, stdin, stderr, schemaChannel: 'stable',
        unmatchedResponses: invalid as unknown as AcpUnmatchedResponsePolicy }), TypeError);
      assert.equal(stdout.listenerCount('data'), 0);
      assert.equal(stderr.listenerCount('data'), 0);
    } finally {
      stdout.destroy(); stdin.destroy(); stderr.destroy();
    }
  }
});
