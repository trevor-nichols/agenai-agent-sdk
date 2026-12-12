// ------------------------------------------------------------------------------------------------
//                coveredWaits.test.ts - Review 32 A's controls: an attached close waits for its release, and close's receipts for the application's reply (item 7)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { readOpenCodeRecording } from '../src/testing/index.js';
import { createOpenCodeAttachHarness } from './support/attachHarness.js';
import { openCodeTurn, select } from './support/harness.js';
import { RECORDED, selection } from './support/lifecycleScene.js';

const nativeFetch = globalThis.fetch;
const outcome = (work: unknown) => Promise.resolve(work).then(() => 'resolved', (error: { reasonCode?: string; message?: string }) => error.reasonCode ?? error.message ?? 'failed');

test('review 32 A control: a standalone close of an attached session returns only once its connection is released', { timeout: 10_000 }, async () => {
  const canceling = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const harness = await createOpenCodeAttachHarness(RECORDED as never, { options: {
    limits: { serverStartTimeoutMs: 700, requestTimeoutMs: 900 },
    async fetch(url, init) {
      const response = await nativeFetch(url, init);
      if (!new URL(String(url)).pathname.endsWith('/event') || !response.body) return response;
      // The event stream's reader, held as the connection lets it go.
      const body = response.body;
      const getReader = body.getReader.bind(body);
      Object.defineProperty(body, 'getReader', { value: (...args: Parameters<typeof getReader>) => {
        const reader = getReader(...args);
        const cancel = reader.cancel.bind(reader);
        Object.defineProperty(reader, 'cancel', { value: async (reason?: unknown) => {
          const canceled = cancel(reason).catch(() => undefined);
          canceling.resolve();
          await release.promise;
          return canceled;
        } });
        return reader;
      } });
      return response;
    },
  } });
  let closing: Promise<string> | undefined;
  try {
    const session = await harness.resumeSession();
    closing = outcome(session.close({ reason: 'idle' }));
    await canceling.promise;
    const held = await Promise.race([closing, delay(225, 'pending')]);
    release.resolve();
    assert.deepEqual({ held, closed: await closing }, { held: 'pending', closed: 'resolved' });
  } finally {
    release.resolve();
    await closing;
    await harness.dispose().catch(() => undefined);
  }
});

test('review 32 A control: close interrupts a turn only once the application\'s reply to its permission is answered', { timeout: 20_000 }, async () => {
  const entered = Promise.withResolvers<void>();
  const answered = Promise.withResolvers<void>();
  const interrupted = Promise.withResolvers<string>();
  let held = false;
  const harness = await createOpenCodeAttachHarness({ ...RECORDED, events: [readOpenCodeRecording('native-turn')] } as never, { options: {
    limits: { serverStartTimeoutMs: 700, requestTimeoutMs: 2_000 },
    async fetch(url, init) {
      const path = new URL(String(url)).pathname;
      if (init?.method === 'POST' && path.endsWith('/interrupt')) interrupted.resolve('interrupted before the reply was answered');
      if (!held && init?.method === 'POST' && /\/permission\/[^/]+\/reply$/u.test(path)) {
        held = true;
        entered.resolve();
        await answered.promise;
      }
      return nativeFetch(url, init);
    },
  } });
  let outputs: AsyncIterator<unknown> | undefined;
  let reply: Promise<string> | undefined;
  let closing: Promise<string> | undefined;
  try {
    const session = await harness.resumeSession();
    assert.equal((await selection(session, 'agent', 'triage')).status, 'completed');
    const execution = session.startTurn(openCodeTurn('Inspect the workspace'));
    outputs = execution.outputs[Symbol.asyncIterator]();
    for (;;) {
      const next = await outputs.next() as IteratorResult<{ kind: string; event: { type: string; payload: { request: never } } }>;
      assert.ok(!next.done, 'the native permission was reached');
      if (next.value.kind === 'event' && next.value.event.type === 'request.opened') {
        reply = outcome(execution.resolveRequest({ resolution: select(next.value.event.payload.request, 'once') } as never));
        break;
      }
    }
    await entered.promise;
    closing = outcome(session.close({ reason: 'idle' }));
    const before = await Promise.race([interrupted.promise, delay(300, 'held')]);
    answered.resolve();
    assert.equal(before, 'held');
  } finally {
    answered.resolve();
    await Promise.allSettled([reply, closing]);
    await Promise.resolve(outputs?.return?.()).catch(() => undefined);
    await harness.dispose().catch(() => undefined);
  }
});
