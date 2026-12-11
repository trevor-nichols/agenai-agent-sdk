// ------------------------------------------------------------------------------------------------
//                compactionCallerAbort.test.ts - A compaction caller that leaves after its item started still leaves the application the item's close and the usage, in Codex's order, on both routes - Dependencies: publicLifecycleHarness
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentOperationId, parseAgentOperationInvocationId, parseAgentTurnId } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

import { CODEX_COMPACT_CONTEXT_OPERATION_ID } from '../src/node/interactionCatalog.js';
import { isCodexAppServerRequest } from '../src/node/protocol.js';
import { CODEX_RECORDED_RELEASES } from './support/codexReleases.js';
import { settleWithin, waitUntil } from './support/providerExecutionReader.js';
import { ENTRY_POINTS, lifecyclePeer, PUBLIC_WAIT_MS, settle, threadId } from './support/publicLifecycleHarness.js';

const TURN = 'compaction-turn';
const ITEM = { id: 'compaction-item', type: 'contextCompaction' };
const USAGE = {
  total: { totalTokens: 1_024, inputTokens: 1_000, cachedInputTokens: 400, outputTokens: 24, reasoningOutputTokens: 8 },
  last: { totalTokens: 124, inputTokens: 100, cachedInputTokens: 0, outputTokens: 24, reasoningOutputTokens: 8 },
  modelContextWindow: 128_000,
};

const label = (output: AgentProviderOutput) => output.kind !== 'event' ? output.kind
  : output.event.type === 'item.started' || output.event.type === 'item.completed'
    ? `${output.event.type} ${output.event.payload.itemKind} ${output.event.payload.status}` : output.event.type;

for (const release of CODEX_RECORDED_RELEASES) for (const api of ENTRY_POINTS) {
  test(`${release} ${api}: a compaction caller that leaves after its item started still hands the application the item's close and the usage, in order`, async (t) => {
    const peer = await lifecyclePeer(t, api, release);
    const session = await peer.open();
    assert.ok(session.operations.kind === 'supported');
    const interrupted = Promise.withResolvers<() => void>();
    peer.state.hook = (message, native) => {
      if (!isCodexAppServerRequest(message)) return false;
      if (message.method === 'thread/compact/start') {
        native.push({ id: message.id, result: {} });
        native.push({ method: 'turn/started', params: { threadId, turn: { id: TURN, items: [], status: 'inProgress' } } });
        native.push({ method: 'item/started', params: { threadId, turnId: TURN, item: ITEM } });
        return true;
      }
      if (message.method !== 'turn/interrupt') return false;
      // Codex drains the interrupted turn only once the caller has gone.
      interrupted.resolve(() => {
        native.push({ id: message.id, result: {} });
        native.push({ method: 'thread/tokenUsage/updated', params: { threadId, turnId: TURN, tokenUsage: USAGE } });
        native.push({ method: 'item/completed', params: { threadId, turnId: TURN, item: ITEM } });
        native.push({ method: 'turn/completed', params: { threadId, turn: { id: TURN, items: [], status: 'interrupted', error: null } } });
      });
      return true;
    };
    const caller = new AbortController();
    const order: string[] = [];
    const invocationId = parseAgentOperationInvocationId(`compaction-caller-abort-${api}`);
    const operation = settle(session.operations.invokeOperation({
      invocation: { invocationId, operationId: parseAgentOperationId(CODEX_COMPACT_CONTEXT_OPERATION_ID), expectedRevision: 1, values: [] },
      observationTurnId: parseAgentTurnId('compaction-caller-abort'), signal: caller.signal,
      onOutput(output) { order.push(label(output)); },
    }));
    await waitUntil(() => order.length > 0, 'the compaction item to start');
    caller.abort();
    assert.deepEqual(await settleWithin(operation, 'the compaction caller to leave', PUBLIC_WAIT_MS), { value: { invocationId, status: 'accepted' } });
    (await settleWithin(interrupted.promise, "the compaction's interrupt"))();
    await waitUntil(() => order.length >= 5, () => `the drained output after the caller left; received ${JSON.stringify(order)}`);
    assert.deepEqual(order, ['item.started context_compaction in_progress', 'usage.observed', 'context.usage.updated',
      'item.completed context_compaction completed', 'usage.observed']);
    await session.close({ reason: 'other' });
  });
}
