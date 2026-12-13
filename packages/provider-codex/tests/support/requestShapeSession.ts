// ------------------------------------------------------------------------------------------------
//                requestShapeSession.ts - A Codex session whose native requests a test opens, answers and settles - Dependencies: codexHarness, protocolSession
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';

import type { AgentEvent, AgentRequest, AgentRequestResolution } from '@agen-ai/agent-protocol';
import type { AgentProviderTurnExecution } from '@agen-ai/agent-runtime';
import type { ProviderDisplayPolicy } from '@agen-ai/provider-kit';

import type { CodexAppServerOutboundMessage, CodexJsonObject, CodexJsonRpcId } from '../../src/node/protocol.js';
import { codexSessionInput, createCodexTestInstance } from './codexHarness.js';
import { readEventsUntil, readProviderOutputs, settleWithin } from './providerExecutionReader.js';
import { canonicalEvents, completeNativeTurn, createProtocolSessionProcess, protocolTurn, startNativeTurn } from './protocolSession.js';

export const REQUEST_SHAPE_THREAD = 'thread-request-shapes';

export interface NativeRequest {
  readonly id: CodexJsonRpcId;
  readonly method: string;
  readonly params: CodexJsonObject;
}

export interface OpenedTurn {
  readonly execution: AgentProviderTurnExecution;
  readonly providerTurnId: string;
  /** Every event through the provider's wait for the first surfaced request, or through the turn's end. */
  readonly events: readonly AgentEvent[];
  readonly requests: readonly AgentRequest[];
}

export interface RequestShapeSessionOptions {
  readonly displayPolicy?: ProviderDisplayPolicy;
  readonly extraSecretValues?: readonly string[];
  readonly now?: () => Date;
}

const readTurn = async (execution: AgentProviderTurnExecution) => canonicalEvents(await settleWithin(
  Array.fromAsync(readProviderOutputs(execution.outputs)), 'the turn to wait for a request or end',
));

/** A turn's Codex sends the test's requests and settles only when the test says so, after any answer was written. */
export async function requestShapeSession(t: TestContext, options: RequestShapeSessionOptions = {}) {
  const queued: (readonly NativeRequest[])[] = [];
  const codex = createProtocolSessionProcess({
    threadId: REQUEST_SHAPE_THREAD,
    onTurnStart(process, id, turn) {
      const turnId = `turn-${turn}`;
      startNativeTurn(process, id, REQUEST_SHAPE_THREAD, turnId);
      for (const request of queued.shift() ?? []) {
        process.push({ id: request.id, method: request.method, params: { threadId: REQUEST_SHAPE_THREAD, turnId, ...request.params } });
      }
    },
  });
  const harness = await createCodexTestInstance({
    processes: [codex],
    options: {
      ...(options.displayPolicy === undefined ? {} : { displayPolicy: options.displayPolicy }),
      ...(options.extraSecretValues === undefined ? {} : { extraSecretValues: options.extraSecretValues }),
      ...(options.now === undefined ? {} : { now: options.now }),
    },
  });
  t.after(() => harness.dispose());
  const session = await harness.adapter.createSession(codexSessionInput(harness));
  let turns = 0;
  const opened = (execution: AgentProviderTurnExecution, providerTurnId: string, events: readonly AgentEvent[]): OpenedTurn => ({
    execution, providerTurnId, events,
    requests: events.flatMap((event) => event.type === 'request.opened' ? [event.payload.request] : []),
  });

  /**
   * Starts a turn in which Codex sends `requests` in order; reads to the provider's wait for a surfaced
   * request, or through the first event `until` matches when the provider answers Codex itself.
   */
  async function open(requests: readonly NativeRequest[], until?: (event: AgentEvent) => boolean): Promise<OpenedTurn> {
    queued.push(requests);
    turns += 1;
    const execution = session.startTurn(protocolTurn(`codex-request-shape-turn-${turns}`));
    const events = until === undefined
      ? await readTurn(execution)
      : await readEventsUntil(execution.outputs, until, 'the provider to answer Codex itself');
    return opened(execution, `turn-${turns}`, events);
  }

  /** Codex resolves the answered request; reads to the wait for the next request it holds, or through the first event `until` matches. */
  async function next(turn: OpenedTurn, requestId: CodexJsonRpcId, until?: (event: AgentEvent) => boolean): Promise<OpenedTurn> {
    codex.push({ method: 'serverRequest/resolved', params: { threadId: REQUEST_SHAPE_THREAD, requestId } });
    const events = until === undefined
      ? await readTurn(turn.execution)
      : await readEventsUntil(turn.execution.outputs, until, 'the next request, or the provider answering Codex itself');
    return opened(turn.execution, turn.providerTurnId, events);
  }

  /** Resolves the request; returns the one reply the provider wrote Codex for it. */
  async function answer(turn: OpenedTurn, resolution: AgentRequestResolution): Promise<CodexAppServerOutboundMessage> {
    const before = codex.sentMessages.length;
    assert.deepEqual(await settleWithin(turn.execution.resolveRequest({ resolution }), 'the resolution receipt'), { status: 'delivered' });
    const replies = codex.sentMessages.slice(before).filter((message) => !('method' in message));
    assert.equal(replies.length, 1);
    return replies[0]!;
  }

  /** Codex resolves `requestIds` and completes the turn; returns the turn's remaining events. */
  async function settle(turn: OpenedTurn, requestIds: readonly CodexJsonRpcId[] = []): Promise<readonly AgentEvent[]> {
    for (const requestId of requestIds) {
      codex.push({ method: 'serverRequest/resolved', params: { threadId: REQUEST_SHAPE_THREAD, requestId } });
    }
    completeNativeTurn(codex, REQUEST_SHAPE_THREAD, turn.providerTurnId);
    const events = await readTurn(turn.execution);
    assert.equal(events.at(-1)?.type, 'turn.completed');
    return events;
  }

  /** Replies the provider wrote to Codex's own requests (JSON-RPC responses), in order. */
  const replies = () => codex.sentMessages.filter((message) => !('method' in message));
  return { open, next, answer, settle, replies, codex, capabilities: harness.instance.capabilities };
}

/** The exact bytes Codex reads for a reply, so key order and every own key, `__proto__` included, are compared. */
export function wire(message: CodexAppServerOutboundMessage): string {
  return JSON.stringify(message);
}
