// ------------------------------------------------------------------------------------------------
//                applicationFailures.test.ts - Compaction observer failures and caller departure on both public routes
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

import { readOpenCodeRecording } from '../src/testing/index.js';
import { invoke } from './support/compactionHarness.js';
import { createOpenCodeHarness, until } from './support/harness.js';

const FAILED = 'opencode_application_callback_failed';
const ALL = ['item.started', 'item.completed', 'usage.observed'];
const recording = readOpenCodeRecording('compaction');
/** When OpenCode 2.2.5 emitted the recorded event, in milliseconds. */
const createdAt = (index: number) => Number(Reflect.get(recording[index]!.event, 'created'));
const eventType = (output: AgentProviderOutput) => output.kind === 'event' ? output.event.type : output.kind;
const failures = (codes: readonly string[]) => codes.filter((code) => code === FAILED);

for (const native of [false, true]) {
  const route = native ? 'raw' : 'registry';

  test(`${route} compaction delivers every recorded output and reports each rejected callback once`, { timeout: 20_000 }, async () => {
    const codes: string[] = [];
    const harness = await createOpenCodeHarness({ events: [recording] },
      { native, options: { onDiagnostic: ({ reasonCode }) => { codes.push(reasonCode); } } });
    try {
      const session = await harness.createSession();
      const seen: string[] = [];
      const result = await invoke(session, async (output) => {
        const event = eventType(output);
        seen.push(event);
        if (event === 'item.started' || event === 'item.completed') throw new Error('The application could not display the item.');
      });
      assert.deepEqual({ status: result.status, seen, failures: failures(codes),
        interrupted: harness.requests().some(({ path }) => String(path).endsWith('/interrupt')) },
      { status: 'completed', seen: ALL, failures: [FAILED, FAILED], interrupted: false });
    } finally {
      await harness.dispose();
    }
  });

  // The registry refuses output once close begins and completes the started item itself; the raw driver keeps handing it in order.
  test(`${route} compaction reports a callback that rejects after awaiting its own session close`, { timeout: 15_000 }, async () => {
    const codes: string[] = [];
    const harness = await createOpenCodeHarness({ events: [recording] },
      { native, options: { onDiagnostic: ({ reasonCode }) => { codes.push(reasonCode); } } });
    try {
      const session = await harness.createSession();
      const seen: string[] = [];
      let closing: Promise<unknown> | undefined;
      const outcome = await invoke(session, async (output) => {
        seen.push(eventType(output));
        closing ??= Promise.resolve(session.close({ reason: 'shutdown' }));
        await closing;
        throw new Error('The application could not finish displaying the item.');
      }).then(({ status }) => status, (error: Error) => error.name);
      await closing;
      const received = native ? ALL : ['item.started', 'item.completed'];
      await until(() => failures(codes).length >= received.length, 'each callback failure report');
      assert.deepEqual({ outcome, seen, failures: failures(codes) },
        { outcome: 'AbortError', seen: received, failures: received.map(() => FAILED) });
    } finally {
      await harness.dispose();
    }
  });

  // The runtime refuses the stale usage once the operation settled; that refusal is not the application's failure.
  test(`${route} compaction reports no callback failure when the caller leaves between recorded frames`, { timeout: 15_000 }, async () => {
    const started = recording.findIndex(({ event }) => event.type === 'session.compaction.started');
    assert.equal(createdAt(started + 1) - createdAt(started), 1_160);
    const paced = recording.flatMap((frame, index) => {
      const pauseMs = index === 0 ? 0 : createdAt(index) - createdAt(index - 1);
      return pauseMs > 0 ? [{ pauseMs }, frame] : [frame];
    });
    const codes: string[] = [];
    const harness = await createOpenCodeHarness({ events: [paced] },
      { native, options: { onDiagnostic: ({ reasonCode }) => { codes.push(reasonCode); } } });
    try {
      const session = await harness.createSession();
      const delivered = Promise.withResolvers<void>();
      const caller = new AbortController();
      const order: string[] = [];
      const result = invoke(session, (output) => {
        order.push(eventType(output));
        delivered.resolve();
      }, caller.signal).then(() => undefined, (error: { cause?: unknown }) => (native ? error : error.cause));
      await delivered.promise;
      // Inside the recording's gap before the first delta; every callback has returned normally.
      await delay(45);
      caller.abort();
      const reason = await result;
      order.push('returned');
      await delay(1_400);
      // Through the registry nothing reaches the application once its call returned.
      const afterReturn = native ? [] : order.slice(order.indexOf('returned') + 1);
      assert.deepEqual({ left: reason === caller.signal.reason, first: order[0], afterReturn, failures: failures(codes) },
        { left: true, first: 'item.started', afterReturn: [], failures: [] });
    } finally {
      await harness.dispose();
    }
  });
}
