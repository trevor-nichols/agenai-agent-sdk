// ------------------------------------------------------------------------------------------------
//                writeAbort.test.ts - Review 33 A P1-1: a caller's abort ends its wait on a write it sent, the write the ledger's, reported once
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { readOpenCodeRecording } from '../src/testing/index.js';
import { createOpenCodeHarness } from './support/harness.js';
import { invoke } from './support/lifecycleScene.js';
import { attachedScene, nativeFetch, outcomeOf, selectTriage, triageWrite } from './support/writeScene.js';

const UNAWAITED = 'opencode_write_settled_unawaited';

test('a selection returns on caller abort while close continues waiting for the same write, reported once for the caller that left',
  { timeout: 10_000 }, async () => {
  const [sent, respond] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const controller = new AbortController();
  const reports: unknown[] = [];
  const { peer, instance, resume } = await attachedScene({
    onDiagnostic(entry) { if (entry.reasonCode === UNAWAITED) reports.push([entry.operation, entry.outcome]); },
    async fetch(url, init) {
      if (!triageWrite(url, init)) return nativeFetch(url, init);
      const reply = await nativeFetch(url, init);
      sent.resolve();
      await respond.promise;
      return reply;
    },
  });
  let [selecting, closing]: Promise<string>[] = [];
  try {
    const session = await resume();
    selecting = outcomeOf(selectTriage(session, controller.signal));
    await sent.promise;
    controller.abort();
    const afterAbort = await Promise.race([selecting, delay(160, 'pending')]);
    closing = outcomeOf(session.close({ reason: 'idle' }));
    const closeWhileSent = await Promise.race([closing, delay(100, 'pending')]);
    respond.resolve();
    await Promise.all([selecting, closing]);
    await delay(30);
    assert.notEqual(afterAbort, 'pending');
    assert.equal(closeWhileSent, 'pending');
    // Close waits for the write without taking it: its caller left on its own first (the 10:25 ruling, review 47 A).
    assert.deepEqual(reports, [['session.switchAgent', 'answered']]);
  } finally {
    respond.resolve();
    await Promise.allSettled([selecting, closing]);
    await Promise.resolve(instance.dispose()).catch(() => undefined);
    await peer.dispose();
  }
});

test('a compaction whose caller aborts before OpenCode answers its write returns at once, the write reported once', { timeout: 10_000 }, async () => {
  const [sent, answer, reported] = [Promise.withResolvers<void>(), Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const controller = new AbortController();
  const reports: unknown[] = [];
  const harness = await createOpenCodeHarness({ events: [readOpenCodeRecording('compaction')] }, { native: true, options: {
    limits: { serverStartTimeoutMs: 1000, requestTimeoutMs: 1600, closeTimeoutMs: 800, disposeTimeoutMs: 1600, terminationGraceMs: 90 },
    onDiagnostic(entry) {
      if (entry.reasonCode !== UNAWAITED || entry.operation !== 'session.compact') return;
      reports.push(entry.outcome);
      reported.resolve();
    },
    async fetch(url, init) {
      const response = await nativeFetch(url, init);
      if (init?.method === 'POST' && new URL(String(url)).pathname.endsWith('/compact')) {
        sent.resolve();
        await answer.promise;
      }
      return response;
    },
  } });
  let pending: Promise<string> | undefined;
  try {
    pending = outcomeOf(invoke(await harness.createSession(), 'compact-session', undefined, controller.signal));
    await sent.promise;
    controller.abort();
    const beforeAnswer = await Promise.race([pending, delay(150, 'pending')]);
    answer.resolve();
    await pending;
    await reported.promise;
    assert.notEqual(beforeAnswer, 'pending');
  } finally {
    answer.resolve();
    await pending;
    await harness.dispose();
  }
  assert.equal(reports.length, 1);
});
