// ------------------------------------------------------------------------------------------------
//                compactionLifecycleMatrix.test.ts - Compaction settlement across ingress bounds and exits
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';

import type { AgentCleanupOutcome, AgentProviderOutput } from '@agen-ai/agent-runtime';

import { OPENCODE_INGRESS_LIMITS } from '../src/node/constants.js';
import {
  accepted, assertLifecycle, CHILD, childTraffic, compactionEnd, completed, CRASH, createCompactionHarness,
  executionFailure, executionSuccess, failed, invoke, lifecycle, rejected, rootEvent, start,
} from './support/compactionHarness.js';
import { until } from './support/harness.js';
import { createTransport } from './support/transport.js';

const exits = [
  { name: 'native success', events: [compactionEnd, executionSuccess], result: completed, status: 'completed' },
  { name: 'native compaction failure', events: [rootEvent('session.compaction.failed', { error: { type: 'provider' } }), executionFailure],
    result: failed, status: 'failed' },
  { name: 'execution failure after compaction end', events: [compactionEnd, executionFailure], result: failed, status: 'failed' },
  { name: 'cancel', events: [], result: rejected, status: 'canceled' },
  { name: 'close', events: [], result: rejected, status: 'canceled' },
  { name: 'crash', events: [{ pauseMs: 50 }, { event: { id: CRASH, type: 'tui.toast.show', data: { variant: 'warning', message: 'Before exit' } } }],
    result: rejected, status: 'failed', exitAfterEvent: CRASH },
  { name: 'stream failure', events: [{ pauseMs: 50 }, { dropStream: true }], result: rejected, status: 'failed' },
] as const;

const isStart = (output: AgentProviderOutput): output is Extract<AgentProviderOutput, { kind: 'event' }> =>
  output.kind === 'event' && output.event.type === 'item.started';

/** Every exit at each ingress bound, with and without retained traffic ahead of the outcome. */
const CASES: { readonly name: string; readonly run: () => Promise<void> }[] = [];
for (const limit of [1, 2, 8, undefined]) {
  for (const pressure of [false, true]) {
    for (const exit of exits) {
      CASES.push({ name: `${limit ?? 'default'} ingress slots, ${pressure ? 'with' : 'without'} retained backlog, ${exit.name}`, run: async () => {
        const outputs: AgentProviderOutput[] = [];
        const driverOutputs: AgentProviderOutput[] = [];
        const capture = (output: AgentProviderOutput) => { driverOutputs.push(output); };
        const capacity = limit ?? OPENCODE_INGRESS_LIMITS.maximumItems;
        const retained = pressure ? childTraffic(Array.from({ length: capacity }, () => '.')) : [];
        const transport = createTransport();
        const controls = exit.name === 'cancel' || exit.name === 'close';
        const harness = await createCompactionHarness({ events: [[...start, ...retained, ...exit.events]],
          ...('exitAfterEvent' in exit ? { exitAfterEvent: exit.exitAfterEvent } : {}) }, {
          ...(limit === undefined ? {} : { limits: { maximumItems: limit } }), ...(controls && pressure ? { fetch: transport.fetch } : {}),
          onDriverOutput: capture,
        });
        const abort = new AbortController();
        let closing: Promise<AgentCleanupOutcome | void> | undefined;
        try {
          const session = await harness.createSession();
          const result = invoke(session, async (output) => {
            outputs.push(output);
            if (!controls || !isStart(output)) return;
            if (pressure) {
              await until(() => transport.events.filter(({ data }) => typeof data === 'object' && data !== null
                && 'sessionID' in data && data.sessionID === CHILD).length >= capacity, 'the transport to receive the retained frames');
              // The transport records a whole batch in one transform. Let the reader drain those queued
              // frames into ingress up to its bound before canceling or closing from the output callback.
              await setImmediate();
            }
            if (exit.name === 'cancel') abort.abort();
            else closing = Promise.resolve(session.close({ reason: 'shutdown' }));
          }, abort.signal);
          // Close owns the stop; output refused after the stop ends as the session's AbortError.
          if (exit.name === 'close') await assert.rejects(result, { name: 'AbortError', message: 'The provider session was closed.' });
          else if (!pressure && exit.result === rejected) await assert.rejects(result, rejected);
          else assert.deepEqual(await result, pressure ? accepted : exit.result);
          await closing;
          if (exit.name === 'cancel') {
            await until(() => lifecycle(driverOutputs).some(({ type }) => type === 'item.completed'), 'the driver to settle compaction output');
          }

          const expected = pressure && !controls ? 'failed' : exit.status;
          assertLifecycle(lifecycle(driverOutputs), expected);
          // The registry delivers the closing item after a cancel, and completes it as canceled itself at close.
          assertLifecycle(lifecycle(outputs), expected);
        } finally {
          abort.abort();
          await harness.dispose();
        }
      } });
    }
  }
}

test('the compaction matrix has 56 cases', () => assert.equal(CASES.length, 56));
for (const { name, run } of CASES) test(name, run);
