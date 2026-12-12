// ------------------------------------------------------------------------------------------------
//                compactionCloseOpen.test.ts - A compaction item still open when the session closes completes once for the application, on both routes, whoever waits - Dependencies: publicLifecycleHarness
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';

import { parseAgentOperationId, parseAgentOperationInvocationId, parseAgentTurnId } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

import { CODEX_COMPACT_CONTEXT_OPERATION_ID } from '../src/node/interactionCatalog.js';
import { isCodexAppServerRequest } from '../src/node/protocol.js';
import { CODEX_RECORDED_RELEASES } from './support/codexReleases.js';
import { settleWithin, waitUntil } from './support/providerExecutionReader.js';
import { ENTRY_POINTS, lifecyclePeer, settle, threadId } from './support/publicLifecycleHarness.js';

const TURN = 'compaction-turn';
const ITEM = { id: 'compaction-item', type: 'contextCompaction' };
const STARTED = 'item.started context_compaction in_progress #1';
const CANCELED = 'item.completed context_compaction canceled #1';
const DRAINED = [STARTED, 'item.completed context_compaction completed #1', 'usage.observed'];

/**
 * How the caller behaves once the item started: it leaves before the close, waits through it, leaves in the same step
 * as the close, or leaves while the application's callback for the item is still pending.
 */
type Caller = 'leaves' | 'waits' | 'leaves-in-close-step' | 'leaves-callback-pending';
/** Codex still holds the compaction turn at close, or answers an interrupt at once with its drain. */
type Codex = 'holds-turn' | 'answers-interrupt';

/** Each output's type; an item's also carries its kind, status and which item it is, numbered as they first appear. */
function labeller() {
  const items = new Map<string, string>();
  const item = (id: string) => items.get(id) ?? items.set(id, `#${items.size + 1}`).get(id)!;
  return (output: AgentProviderOutput) => output.kind !== 'event' ? output.kind
    : output.event.type === 'item.started' || output.event.type === 'item.completed'
      ? `${output.event.type} ${output.event.payload.itemKind} ${output.event.payload.status} ${item(output.event.payload.itemId)}` : output.event.type;
}

async function closeDuring(t: test.TestContext, api: (typeof ENTRY_POINTS)[number], release: string, caller: Caller, codex: Codex) {
  const peer = await lifecyclePeer(t, api, release);
  const session = await peer.open();
  assert.ok(session.operations.kind === 'supported');
  peer.state.hook = (message, native) => {
    if (!isCodexAppServerRequest(message)) return false;
    if (message.method === 'thread/compact/start') {
      native.push({ id: message.id, result: {} });
      native.push({ method: 'turn/started', params: { threadId, turn: { id: TURN, items: [], status: 'inProgress' } } });
      native.push({ method: 'item/started', params: { threadId, turnId: TURN, item: ITEM } });
      return true;
    }
    if (message.method !== 'turn/interrupt') return false;
    if (codex === 'answers-interrupt') {
      native.push({ id: message.id, result: {} });
      native.push({ method: 'item/completed', params: { threadId, turnId: TURN, item: ITEM } });
      native.push({ method: 'turn/completed', params: { threadId, turn: { id: TURN, items: [], status: 'interrupted', error: null } } });
    }
    return true;
  };
  const signal = new AbortController();
  const label = labeller();
  const order: string[] = [];
  const pending = Promise.withResolvers<void>();
  t.after(() => pending.resolve());
  const invocationId = parseAgentOperationInvocationId(`compaction-close-${api}`);
  const operation = settle(session.operations.invokeOperation({
    invocation: { invocationId, operationId: parseAgentOperationId(CODEX_COMPACT_CONTEXT_OPERATION_ID), expectedRevision: 1, values: [] },
    observationTurnId: parseAgentTurnId('compaction-close'), signal: signal.signal,
    onOutput(output) {
      order.push(label(output));
      if (caller === 'leaves-callback-pending' && order.length === 1) return pending.promise;
      return undefined;
    },
  }));
  await waitUntil(() => order.length > 0, 'the compaction item to start');
  if (caller === 'leaves') {
    signal.abort();
    await settleWithin(operation, 'the caller to leave');
    await delay(20);
  }
  if (caller === 'leaves-callback-pending') {
    signal.abort();
    await delay(20);
  }
  if (caller === 'leaves-in-close-step') signal.abort();
  const closed = await settleWithin(settle(session.close({ reason: 'other' })), 'the close', 5_000);
  const result = await settleWithin(operation, 'the operation');
  await waitUntil(() => order.length >= 2, () => `the item's completion; received ${JSON.stringify(order)}`);
  await delay(50);
  await setImmediate();
  const failures = peer.diagnostics.map(({ reasonCode }) => reasonCode).filter((code) => /callback|completion_rejected/u.test(code));
  return { closed, result, order, interrupts: peer.writes('turn/interrupt').length, failures, invocationId };
}

for (const release of CODEX_RECORDED_RELEASES) for (const api of ENTRY_POINTS) {
  for (const caller of ['leaves', 'waits'] as const) for (const codex of ['holds-turn', 'answers-interrupt'] as const) {
    test(`${release} ${api}: the caller ${caller} and the session closes while Codex ${codex}: the item completes once`, { timeout: 10_000 }, async (t) => {
      const { closed, result, order, interrupts, failures, invocationId } = await closeDuring(t, api, release, caller, codex);
      // A caller that left had Codex interrupt the compaction; Codex's own drain, when it comes before the close, ends the item.
      assert.deepEqual({ closed, order, interrupts, failures }, {
        closed: { value: undefined }, order: caller === 'leaves' && codex === 'answers-interrupt' ? DRAINED : [STARTED, CANCELED],
        interrupts: caller === 'leaves' ? 1 : 0, failures: [],
      });
      // On the registry the session's stop ends the waiting caller's wait; on the raw driver the operation ends with that stop.
      if (caller === 'leaves' || api === 'registry') assert.deepEqual(result, { value: { invocationId, status: 'accepted' } });
      else assert.equal((result.error as Error | undefined)?.name, 'AbortError');
    });
  }
  for (const caller of ['leaves-in-close-step', 'leaves-callback-pending'] as const) {
    test(`${release} ${api}: the caller ${caller} and Codex holds the turn: the item completes once and the caller's result stays accepted`, { timeout: 10_000 }, async (t) => {
      const { closed, result, order, failures, invocationId } = await closeDuring(t, api, release, caller, 'holds-turn');
      assert.deepEqual({ closed, result, order, failures }, {
        closed: { value: undefined }, result: { value: { invocationId, status: 'accepted' } }, order: [STARTED, CANCELED], failures: [],
      });
    });
  }
}
