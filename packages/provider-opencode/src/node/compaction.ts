// ------------------------------------------------------------------------------------------------
//                compaction.ts - OpenCode's own manual compaction as a session-control operation
// ------------------------------------------------------------------------------------------------

import { AsyncLocalStorage } from 'node:async_hooks';

import { AGENT_OPERATION_OUTPUT_TEXT_MAX_LENGTH, type AgentOperationInvocation, type AgentOperationResult, type AgentSessionId,
  type AgentTurnId } from '@agen-ai/agent-protocol';
import { isAgentRuntimeDeliveryRefusal, type AgentProviderOutput, type AgentProviderOutputObserver } from '@agen-ai/agent-runtime';

import type { OpenCodeCollaborationGraph } from './collaboration.js';
import { mapOpenCodeCompactionEvent } from './events/compactionItems.js';
import { mapOpenCodeEvent } from './events/mapper.js';
import { createOpenCodeNotices } from './events/notices.js';
import type { OpenCodeEvent } from './events/stream.js';
import { createOpenCodeTurnState, nativeId, nativeSessionIdOf, type OpenCodeTurnContext } from './events/types.js';
import { OPENCODE_TURN_DEADLINE_MS } from './constants.js';
import type { OpenCodeDisplay } from './displayText.js';
import { OPENCODE_COMPACT_SESSION_OPERATION_ID } from './interactionCatalog.js';
import type { OpenCodeWriteOwner } from './joinedCalls.js';
import type { OpenCodeMaterialization, OpenCodeMaterializationRuntime } from './materializationRuntime.js';
import { openCodeUnreachable, type OpenCodeHttpClient } from './transport/client.js';
import { createOpenCodeTurnPublication } from './turnPublication.js';
import { OpenCodeTurnError } from './turnErrors.js';
import { submitOpenCodePrompt } from './promptSubmission.js';
import { openCodeStopCaused } from './sessionStop.js';
import { within } from './within.js';
import { observeOpenCodeApplication } from './applicationCallbacks.js';

export class OpenCodeOperationError extends Error {
  constructor(readonly reasonCode: string) {
    super('The OpenCode session operation could not be completed.');
    this.name = 'OpenCodeOperationError';
  }
}

/** A callback can start its own session's close, including after an await. */
const callbackReservation = new AsyncLocalStorage<AbortSignal | undefined>();
export const isOpenCodeCompactionOutput = (reservation: AbortSignal): boolean => callbackReservation.getStore() === reservation;

/** Compaction uses the bound session's operation evidence and notices; turn events stay in ingress. */
const COMPACTION_EVENTS = new Set([
  'session.inbox.delivered', 'session.inbox.cancelled', 'session.execution.started', 'session.execution.succeeded',
  'session.execution.failed', 'session.execution.interrupted', 'session.compaction.started', 'session.compaction.delta', 'session.compaction.ended',
  'session.compaction.failed', 'session.step.failed', 'session.step.ended', 'session.status', 'session.usage.updated',
  'session.retry.scheduled',
]);

function belongsToCompaction(event: OpenCodeEvent, root: string, inbox: string | undefined): boolean {
  const sessionId = nativeSessionIdOf(event);
  // The router only delivers session-less notices apart from a shell exit, whose owner is found from its creation.
  if (sessionId === undefined) return event.type !== 'shell.exited';
  if (sessionId !== root) return false;
  if (event.type === 'session.inbox.enqueued') return nativeId(event.data.inboxID) === inbox;
  const compactionInput = event.type.startsWith('session.compaction.') ? nativeId(event.data.inputID) : undefined;
  return COMPACTION_EVENTS.has(event.type) && (compactionInput === undefined || compactionInput === inbox);
}

/**
 * `POST /api/session/:id/compact` asks OpenCode to compact the session itself. Its compaction becomes a
 * context-compaction item; a request a subagent opens meanwhile stays pending in OpenCode for the next turn to show. The
 * compaction and its execution have separate end events. If retained events fill ingress ahead of the outcome, the
 * operation returns `accepted` after closing its item through publication teardown.
 */
export async function invokeOpenCodeCompaction(input: {
  readonly invocation: AgentOperationInvocation;
  readonly owner: OpenCodeWriteOwner;
  readonly sessionId: AgentSessionId;
  readonly observationTurnId: AgentTurnId;
  readonly nativeSessionId: string;
  readonly runtime: Pick<OpenCodeMaterializationRuntime, 'stopCurrent'>;
  /** The session's server, acquired through its owner, and the owner's gate for the compaction's request. */
  readonly acquire: () => Promise<OpenCodeMaterialization>;
  readonly gated: (client: OpenCodeHttpClient) => OpenCodeHttpClient;
  /** Whether the compaction's request was handed to the transport: a compaction never sent left OpenCode nothing. */
  readonly dispatched: () => boolean;
  readonly graph: OpenCodeCollaborationGraph;
  readonly display: OpenCodeDisplay;
  readonly now: () => Date;
  readonly onOutput?: AgentProviderOutputObserver;
  readonly onProviderExecutionStarted?: () => void;
  /** Tells the instance a content-free reason: an application callback's failure, the application's, never the runtime's refusal. */
  readonly warn?: (reasonCode: string) => void;
  readonly signal?: AbortSignal;
  /** The caller's own signal: its abort ends only the caller's wait, while close's stop (in `signal`) is the teardown's. */
  readonly caller?: AbortSignal;
  /** Aborts as the session's close begins: from then on OpenCode's work no longer waits on the application's callbacks. */
  readonly closing?: AbortSignal;
  /** Told as OpenCode's part ends, before the operation waits for the application's callbacks. */
  readonly ended?: () => void;
}): Promise<AgentOperationResult> {
  if (input.invocation.operationId !== OPENCODE_COMPACT_SESSION_OPERATION_ID || input.invocation.values.length !== 0) {
    throw new OpenCodeOperationError('opencode_operation_unsupported');
  }
  const materialization = await input.acquire();
  const client = input.gated(materialization.client);
  const context: OpenCodeTurnContext = { sessionId: input.sessionId, turnId: input.observationTurnId,
    nativeSessionId: input.nativeSessionId, materializationRevision: materialization.revision, display: input.display };
  const state = createOpenCodeTurnState();
  const publication = createOpenCodeTurnPublication(input.display);
  const mapping = (occurredAt: string) => ({ context, state, occurredAt, workspace: materialization.workspace, mcpServers: materialization.mcpServers() });
  let inbox: string | undefined;
  const consumer = materialization.attach((event) => belongsToCompaction(event, input.nativeSessionId, inbox));
  const signal = AbortSignal.any([AbortSignal.timeout(OPENCODE_TURN_DEADLINE_MS), ...(input.signal ? [input.signal] : [])]);
  const outputWait = input.closing ? AbortSignal.any([signal, input.closing]) : signal;
  // A slow callback can delay publication. Caller departure or close lets native cleanup continue independently.
  let handing: Promise<unknown> = Promise.resolve();
  let stopped: { kind: 'runtime-refusal' | 'application-stop'; reason: unknown } | undefined;
  // A failed callback still receives every later output. The runtime can refuse publication while the provider still
  // delivers native cleanup evidence to its observer, so every started item still closes there.
  const hand = async (output: AgentProviderOutput) => {
    if (!input.onOutput) return;
    const told = handing.then(() => observeOpenCodeApplication(() => callbackReservation.run(input.signal, () => input.onOutput!(output)), input.warn,
      (error) => {
        if (isAgentRuntimeDeliveryRefusal(error)) stopped = { kind: 'runtime-refusal', reason: error };
        else if (!stopped && openCodeStopCaused(error) && (input.closing?.aborted || input.caller?.aborted)) stopped = { kind: 'application-stop', reason: error };
      }));
    handing = told;
    await within(told, outputWait, () => undefined);
  };
  const deliver = async (published: readonly AgentProviderOutput[]) => {
    for (const output of published) await hand(output);
  };
  let compactionEnd: { readonly event: OpenCodeEvent; readonly occurredAt: string } | undefined;
  let delivered = false;
  const notices = createOpenCodeNotices(materialization.client);
  const accepted = (): AgentOperationResult => Object.freeze({ invocationId: input.invocation.invocationId, status: 'accepted' });
  const flush = (outcome: 'canceled' | 'failed') => publication.teardown(mapping(input.now().toISOString()), outcome,
    () => materialization.usage.checkpoint('observation_interrupted'));
  const { ingress, backpressure } = materialization.router;
  async function observe(event: OpenCodeEvent) {
    const occurredAt = input.now().toISOString();
    if (event.type === 'session.compaction.ended') {
      // Both the compaction and its execution must succeed before publishing successful completion.
      if (delivered) compactionEnd ??= { event, occurredAt };
      return;
    }
    if (event.type === 'session.compaction.failed') compactionEnd = undefined;
    const mapped = mapOpenCodeEvent({ ...mapping(occurredAt), graph: input.graph, inboxId: inbox, delivered,
      descendant: materialization.descendant }, event);
    if (mapped.delivered) delivered = true;
    const warnings = await notices.observe({ context, occurredAt, delivered,
      descendant: materialization.descendant, signal }, event);
    await deliver(publication.publish([...mapped.outputs, ...warnings]));
    if (mapped.terminal?.outcome === 'completed' && compactionEnd) {
      await deliver(publication.publish(mapOpenCodeCompactionEvent({ context, state, ...compactionEnd })));
    }
    return mapped.terminal;
  }
  try {
    signal.throwIfAborted();
    input.onProviderExecutionStarted?.();
    inbox = await submitOpenCodePrompt({ client, ingress, inbox: materialization.inbox, nativeSessionId: input.nativeSessionId,
      body: {}, owned: materialization.owned, purpose: 'compaction', owner: input.owner,
      admit: () => signal.throwIfAborted(), ...(input.caller ? { caller: input.caller } : {}) });
    if (!inbox) throw new OpenCodeTurnError('opencode_compaction_receipt_invalid');
    for (;;) {
      const item = await consumer.nextWhileReadable(signal);
      if (!item) {
        await deliver(flush('failed'));
        return accepted();
      }
      if (item.kind === 'failed') throw item.error;
      if (item.kind !== 'event') continue;
      const terminal = await observe(item.event);
      if (terminal) {
        state.terminal = terminal.outcome;
        const occurredAt = input.now().toISOString();
        const status = terminal.outcome === 'completed' && compactionEnd ? 'completed' : terminal.outcome === 'canceled' ? 'canceled' : 'failed';
        await deliver(publication.teardown(mapping(occurredAt), terminal.outcome, () => materialization.usage.take()));
        // OpenCode's summary, which no item carries: the result's own text, as the display publishes OpenCode's.
        const summary = status === 'completed' ? input.display.text(compactionEnd?.event.data.text, AGENT_OPERATION_OUTPUT_TEXT_MAX_LENGTH, 'compaction.summary')?.text : undefined;
        return Object.freeze({ invocationId: input.invocation.invocationId, status,
          ...(status === 'completed' ? { outputText: summary ?? 'OpenCode compacted the conversation.' } : {}),
          ...(status === 'failed' ? { error: Object.freeze({ category: 'provider', code: 'opencode_compaction_failed',
            message: 'OpenCode could not compact the conversation.', recovery: Object.freeze({ kind: 'none' }),
            context: Object.freeze({ component: 'provider-opencode', operation: 'opencode.compaction' }) }) } : {}) });
      }
    }
  } catch (error) {
    const pressuredInbox = signal.aborted && backpressure().aborted ? inbox : undefined;
    if (inbox && !state.terminal && !pressuredInbox) {
      for await (const item of consumer.drain()) {
        if (item.kind === 'failed') break;
        if (item.kind !== 'event') continue;
        try {
          if (await observe(item.event)) break;
        } catch { /* Continue draining after a mapping or callback failure. */ }
      }
    }
    let closing: readonly AgentProviderOutput[] = [];
    try {
      closing = flush(input.signal?.aborted ? 'canceled' : 'failed');
    } catch { /* the operation already failed */ }
    for (const output of closing) {
      try { await hand(output); } catch { /* the operation already failed */ }
    }
    if (pressuredInbox) {
      const entry = ingress.entry(pressuredInbox);
      if (entry?.state.kind === 'pending') await materialization.inbox.cancel(pressuredInbox, input.owner).catch(() => undefined);
      // The execution OpenCode delivered this compaction into, never a later one.
      if (entry?.state.kind === 'delivered') await materialization.interrupt({ sessionId: input.nativeSessionId, epoch: entry.state.epoch, owner: input.owner });
      return accepted();
    }
    // Whatever OpenCode has not settled stays with the runtime's teardown, so the session's close still reports it. A
    // compaction never sent left OpenCode nothing of its own: the server, and work it still runs (a subagent), stay.
    if (input.dispatched()) {
      const stopping = input.runtime.stopCurrent(materialization.revision, undefined, input.owner).catch(() => undefined);
      // A caller that stopped waiting has its answer now; the teardown goes on, the write it sent the ledger's.
      if (!input.caller?.aborted && (materialization.owned || !openCodeUnreachable(error))) await stopping;
    }
    throw error;
  } finally {
    consumer.detach();
    // OpenCode's part is over, so close need not wait; the operation itself returns once every output it handed the
    // application settled, its usage among them.
    input.ended?.();
    await within(handing, input.caller, () => undefined);
    if (stopped) throw stopped.reason;
  }
}
