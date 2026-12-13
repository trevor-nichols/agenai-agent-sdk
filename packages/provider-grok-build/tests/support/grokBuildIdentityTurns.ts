// ------------------------------------------------------------------------------------------------
//                grokBuildIdentityTurns.ts - Scripted Grok turns and the documented identity rules
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { TestContext } from 'node:test';
import type { AgentEvent } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';
import type { GrokBuildProviderOptions } from '@agen-ai/provider-grok-build/node';
import type { GrokBuildJson, GrokBuildPeerMessage, GrokBuildPeerTurn } from '@agen-ai/provider-grok-build/testing';

import { createGrokBuildAdapterHarness, GROK_BUILD_TEST_THREAD_ID, grokBuildTurnCommand } from './grokBuildAdapterTestHarness.js';
import { done, select } from './grokBuildRequestTestSupport.js';

export const sessionId = GROK_BUILD_TEST_THREAD_ID;
export const CHILD = '01a1ec1f-0f99-7bb2-8f21-8d309241be4a';
export const OPTIONS = [{ optionId: 'allow-once', name: 'Allow', kind: 'allow_once' }, { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' }];
export const ALLOWED = { outcome: { outcome: 'selected', optionId: 'allow-once' } };
export const CANCELLED = { outcome: { outcome: 'cancelled' } };
/** The shape Grok 2.0.15 sends on its logged-in route: 85 characters of `[a-z0-9_-]` and a newline. The value is synthetic. */
export const LOGGED_IN = 'hosted_mcp-0123456789abcdef0123456789abcdef\ncall_0f3a9c2e-7b41-4d8a-9e15-c6b2d7f80a13';
/** The test credential the provider protects in the credential cases. */
export const KEY = 'test-value-0000';

export const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
/** The README's rule for an id the protocol cannot carry as a reference. */
export const digest = (scope: 'tool' | 'session' | 'request', id: string) => `grok-${scope}-sha256-${sha256(JSON.stringify(id))}`;
/** Local ids hash `kind\0identity`, and an identity that is not well-formed UTF-16 its JSON text after a NUL. */
export const localIdOf = (kind: string, identity: string) => `grok-${kind}-${sha256(identity.isWellFormed()
  ? `${kind}\u0000${identity}` : `\u0000utf16\u0000${kind}\u0000${JSON.stringify(identity)}`).slice(0, 24)}`;
export const itemIdOf = (id: string, kind = 'tool') => localIdOf(kind, id);
export const toolCall = (toolCallId: string, index: number) => ({ toolCallId, title: `Run command ${index + 1}`, kind: 'execute' });
export const sessionUpdate = (session: string, update: Record<string, GrokBuildJson>) => ({ sessionId: session, update });
export const eventsOf = (outputs: readonly AgentProviderOutput[]) => outputs.flatMap((output) => output.kind === 'event' ? [output.event] : []);
export const outcomeOf = (events: readonly AgentEvent[]) => {
  const last = events.at(-1);
  return last?.type === 'turn.completed' ? last.payload.outcome : undefined;
};
export const subjectOf = (event: AgentEvent) => event.type === 'request.opened' && event.payload.request.requestKind === 'approval'
  && 'itemId' in event.payload.request.subject ? event.payload.request.subject.itemId : undefined;
/** Each item event as `type:status:reference`, and each request opening or withdrawal by its type. */
export const lifecycleOf = (events: readonly AgentEvent[], itemId: string | undefined, ref: 'itemId' | 'conversationId' = 'itemId') =>
  events.flatMap((event) => {
    if ((event.type === 'item.started' || event.type === 'item.completed') && event.payload.itemId === itemId) {
      return [`${event.type}:${event.payload.status}:${event.providerRefs?.[ref]}`];
    }
    return event.type === 'request.opened' || event.type === 'request.unavailable' ? [event.type] : [];
  });

export interface Observed {
  readonly outputs: readonly AgentProviderOutput[];
  readonly answers: readonly unknown[];
  readonly received: readonly GrokBuildPeerMessage[];
}

/** Runs one turn over the scripted Grok and answers every approval with Grok's allow-once. */
export async function observe(t: TestContext, onPrompt: (turn: GrokBuildPeerTurn, answers: unknown[]) => Promise<void>,
  provider?: GrokBuildProviderOptions): Promise<Observed> {
  const answers: unknown[] = [];
  const harness = createGrokBuildAdapterHarness('scripted', [], [], { ...(provider ? { provider } : {}), script: {
    async onPrompt(turn) { await onPrompt(turn, answers); return done(turn); },
  } });
  t.after(harness.cleanup);
  const execution = (await harness.createSession()).startTurn(grokBuildTurnCommand());
  const outputs: AgentProviderOutput[] = [];
  for await (const output of execution.outputs) {
    outputs.push(output);
    if (output.kind !== 'event' || output.event.type !== 'request.opened') continue;
    assert.equal((await execution.resolveRequest({ resolution: select(output.event.payload.request, 'allow-once') })).status, 'delivered');
  }
  return { outputs, answers, received: harness.peer.received };
}

/** Each id: Grok's `tool_call`, its permission request for that call, then the completing `tool_call_update`. */
export function approvedTools(ids: readonly string[]) {
  return async (turn: GrokBuildPeerTurn, answers: unknown[]) => {
    for (const [index, id] of ids.entries()) {
      turn.notify('session/update', sessionUpdate(sessionId, { sessionUpdate: 'tool_call', ...toolCall(id, index), status: 'pending' }));
      answers.push((await turn.request('session/request_permission', { sessionId, toolCall: toolCall(id, index), options: OPTIONS })).result);
      turn.notify('session/update', sessionUpdate(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: id, status: 'completed' }));
    }
  };
}

/** One item for the call, its approval on that item, and the same published reference on all of them and the evidence. */
export function assertCorrelated(observed: Observed, itemId: string, reference: string): void {
  const events = eventsOf(observed.outputs);
  assert.deepEqual(events.flatMap((event) => (event.type === 'item.started' || event.type === 'item.completed')
    && event.payload.itemId === itemId ? [`${event.type}:${event.payload.status}:${event.providerRefs?.itemId}`] : []),
  [`item.started:pending:${reference}`, `item.completed:completed:${reference}`]);
  assert.deepEqual(events.filter((event) => event.type === 'request.opened' && event.providerRefs?.itemId === reference).map(subjectOf), [itemId]);
  const started = observed.outputs.find((output) => output.kind === 'event' && output.event.type === 'item.started'
    && output.event.payload.itemId === itemId);
  assert.equal(started?.kind === 'event' ? (started.evidence?.data as { toolCallId?: string }).toolCallId : undefined, reference);
}

export function assertCompletedWithoutCancel(observed: Observed, answers: number): void {
  const events = eventsOf(observed.outputs);
  assert.deepEqual(observed.answers, Array.from({ length: answers }, () => ALLOWED));
  assert.equal(events.some((event) => event.type === 'runtime.error'), false);
  assert.deepEqual(observed.received.filter(({ method }) => method === 'session/cancel'), []);
  assert.equal(outcomeOf(events), 'completed');
}
