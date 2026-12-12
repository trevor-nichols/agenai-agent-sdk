import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentOperationId, parseAgentOperationInvocationId, parseAgentTurnId } from '@agen-ai/agent-protocol';
import { AgentProviderContractError, type AgentCleanupOutcome } from '@agen-ai/agent-runtime';

import { CODEX_PROVIDER_KEY } from '../src/index.js';
import { CODEX_COMPACT_CONTEXT_OPERATION_ID } from '../src/node/interactionCatalog.js';
import { CODEX_RECORDED_RELEASES } from './support/codexReleases.js';
import { readEventsUntil, settleWithin } from './support/providerExecutionReader.js';
import { acknowledgeTurn, completeTurn, ENTRY_POINTS, lifecyclePeer, methodOf, PUBLIC_WAIT_MS, settle, startTurn, threadId } from './support/publicLifecycleHarness.js';

const CLOSE = { reason: 'other' } as const;
const invocationId = parseAgentOperationInvocationId('test-compaction');
const COMPACTION = {
  invocation: { invocationId, operationId: parseAgentOperationId(CODEX_COMPACT_CONTEXT_OPERATION_ID), expectedRevision: 1, values: [] },
  observationTurnId: parseAgentTurnId('test-compaction-observation'),
} as const;

function scriptCompaction(peer: Awaited<ReturnType<typeof lifecyclePeer>>): void {
  peer.state.hook = (message, native) => {
    if (methodOf(message) !== 'thread/compact/start') return false;
    acknowledgeTurn(message, native);
    for (const phase of ['started', 'completed']) {
      native.push({
        method: `item/${phase}`, params: { threadId, turnId: 'turn-file-change', item: { type: 'contextCompaction', id: 'test-compaction' } },
      });
    }
    completeTurn(native);
    return true;
  };
}

function callbackFailures(peer: Awaited<ReturnType<typeof lifecyclePeer>>) {
  return peer.diagnostics.filter(({ reasonCode }) => reasonCode === 'codex_application_callback_failed').map(({ operation }) => operation);
}

for (const release of CODEX_RECORDED_RELEASES) {
  for (const api of ENTRY_POINTS) {
    test(`${release} ${api} a pre-aborted close sends nothing to a running turn`, async (t) => {
      const peer = await lifecyclePeer(t, api, release);
      const session = await peer.open();
      const terminal = Promise.withResolvers<() => void>();
      peer.state.hook = (message, native) => {
        if (methodOf(message) !== 'turn/start') return false;
        acknowledgeTurn(message, native, true);
        terminal.resolve(() => completeTurn(native));
        return true;
      };
      const { outputs } = startTurn(session);
      await readEventsUntil(outputs, (event) => event.type === 'request.opened', 'the native approval');
      const signal = AbortSignal.abort(new DOMException('test close caller departed', 'AbortError'));
      const beforeClose = peer.wire.length;
      const outcome = Promise.resolve().then(() => session.close({ ...CLOSE, signal }));
      await assert.rejects(settleWithin(outcome, 'the pre-aborted close to leave', PUBLIC_WAIT_MS), (error) => error === signal.reason);
      assert.equal(peer.wire.length, beforeClose);

      (await terminal.promise)();
      await readEventsUntil(outputs, (event) => event.type === 'turn.completed', 'the uninterrupted turn to complete');
      assert.deepEqual(await session.close(CLOSE), undefined);
      assert.deepEqual(peer.writes('turn/interrupt'), []);
    });

    test(`${release} ${api} closing from a successful output callback ends compaction without a callback-failure diagnostic`, async (t) => {
      const peer = await lifecyclePeer(t, api, release);
      const session = await peer.open();
      assert.equal(session.operations.kind, 'supported');
      scriptCompaction(peer);
      let close: Promise<AgentCleanupOutcome | void> | undefined;
      const outputs: string[] = [];
      const operation = settle(session.operations.invokeOperation({
        ...COMPACTION,
        onOutput(output) {
          outputs.push(output.kind !== 'event' ? output.kind : output.event.type === 'item.started' || output.event.type === 'item.completed'
            ? `${output.event.type} ${output.event.payload.status}` : output.event.type);
          close ??= Promise.resolve(session.close(CLOSE));
        },
      }));
      const outcome = await settleWithin(operation, 'compaction to settle when its output callback closes the session');
      assert.ok(close);
      assert.equal(await settleWithin(close, 'the reentrant close to finish'), undefined);
      // The close stops the session within the item's own callback, so the item completes canceled on either route.
      assert.deepEqual({
        error: (outcome.error as Error | undefined)?.name,
        outputs,
        diagnostics: callbackFailures(peer),
      }, { error: 'AbortError', outputs: ['item.started in_progress', 'item.completed canceled'], diagnostics: [] });
    });

    test(`${release} ${api} actual thrown and rejected output callbacks each report once`, async (t) => {
      const peer = await lifecyclePeer(t, api, release);
      const session = await peer.open();
      assert.equal(session.operations.kind, 'supported');
      scriptCompaction(peer);
      let callbacks = 0;
      const outcome = await session.operations.invokeOperation({
        ...COMPACTION,
        onOutput() {
          callbacks++;
          if (callbacks === 1) throw new Error('test output callback threw');
          if (callbacks === 2) return Promise.reject(new Error('test output callback rejected'));
        },
      });
      assert.deepEqual(outcome, { invocationId, status: 'completed' });
      assert.equal(callbacks, 3);
      assert.deepEqual(callbackFailures(peer), ['onOutput', 'onOutput']);
    });

    test(`${release} ${api} a callback failing with the runtime's own refusal shape is still the application's failure`, async (t) => {
      const peer = await lifecyclePeer(t, api, release);
      const session = await peer.open();
      assert.equal(session.operations.kind, 'supported');
      scriptCompaction(peer);
      const lookAlike = () => new AgentProviderContractError(CODEX_PROVIDER_KEY, 'session_closed', 'Agent provider session is closed.',
        { cause: new DOMException('The application stopped.', 'AbortError') });
      let callbacks = 0;
      const outcome = await session.operations.invokeOperation({
        ...COMPACTION,
        onOutput() {
          callbacks++;
          if (callbacks === 1) throw lookAlike();
          if (callbacks === 2) return Promise.reject(lookAlike());
        },
      });
      assert.deepEqual(outcome, { invocationId, status: 'completed' });
      assert.equal(callbacks, 3);
      assert.deepEqual(callbackFailures(peer), ['onOutput', 'onOutput']);
    });
  }
}
