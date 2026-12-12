// ------------------------------------------------------------------------------------------------
//                tokenUsageTraffic.ts - Codex thread-total traffic and ledger helpers for usage tests - Dependencies: codexHarness
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import type test from 'node:test';

import {
  parseAgentProviderConversationId,
  parseAgentSessionId,
  parseAgentTurnId,
  type AgentEvent,
  type AgentUsageObservedEvent,
} from '@agen-ai/agent-protocol';
import {
  admitTokenUsageEvent,
  createTokenUsageLedger,
  summarizeTokenUsageView,
  type AgentProviderOutput,
} from '@agen-ai/agent-runtime';

import type { CodexAppServerInboundMessage } from '../../src/node/protocol.js';
import { createScriptedCodexProcess } from '../../src/testing/index.js';
import { codexSessionInput, createCodexTestInstance } from './codexHarness.js';
import { runtimeEventsFixture } from './codexMapping.js';
import { codexTestConfiguration } from './testConfiguration.js';

export const THREAD_ID = 'thread-1';
const SESSION_ID = parseAgentSessionId('codex-usage-session');
export type Totals = Readonly<{ input: number; cached: number; output: number; reasoning: number }>;

// ------------------------------------------------------------------------------------------------
//                Native Traffic
// ------------------------------------------------------------------------------------------------

/** The captured official-shape record: input 30, cached 0, output 12, reasoning 0, window 1000. */
export function capturedUsage(): CodexAppServerInboundMessage {
  const record = runtimeEventsFixture().notifications
    .find((message) => 'method' in message && message.method === 'thread/tokenUsage/updated');
  assert.ok(record);
  return record;
}

export const breakdown = ({ input, cached, output, reasoning }: Totals, totalTokens = input + output) => ({
  totalTokens, inputTokens: input, cachedInputTokens: cached, outputTokens: output, reasoningOutputTokens: reasoning,
});

export function usage(turnId: string, total: Totals, last: Totals, options: Readonly<{ totalTokens?: number; window?: number }> = {}) {
  return { method: 'thread/tokenUsage/updated', params: { threadId: THREAD_ID, turnId, tokenUsage: {
    total: breakdown(total, options.totalTokens), last: breakdown(last), modelContextWindow: options.window ?? 1_000,
  } } } satisfies CodexAppServerInboundMessage;
}

export function threadUsage(threadId: string, turnId: string, total: Totals): CodexAppServerInboundMessage {
  return { method: 'thread/tokenUsage/updated', params: { threadId, turnId, tokenUsage: {
    total: breakdown(total), last: breakdown(total), modelContextWindow: 1_000,
  } } };
}

/** A completed native `spawnAgent` call on `senderThreadId` that created `childThreadId`. */
export const spawned = (senderThreadId: string, turnId: string, childThreadId: string): CodexAppServerInboundMessage => ({
  method: 'item/completed',
  params: { threadId: senderThreadId, turnId, item: {
    type: 'collabAgentToolCall', id: `spawn-${childThreadId}`, tool: 'spawnAgent', status: 'completed', senderThreadId,
    receiverThreadIds: [childThreadId], agentsStates: { [childThreadId]: { status: 'running', message: null } }, prompt: 'Help.',
  } },
});

export const started = (turnId: string): CodexAppServerInboundMessage =>
  ({ method: 'turn/started', params: { threadId: THREAD_ID, turn: { id: turnId } } });
export const completed = (turnId: string, status = 'completed'): CodexAppServerInboundMessage =>
  ({ method: 'turn/completed', params: { threadId: THREAD_ID, turn: { id: turnId, status } } });

/** A started (or resumed) Codex session through the public driver; each turn answers its own `turn/start`. */
export async function usageSession(t: test.TestContext, options: Readonly<{ resume?: boolean }> = {}) {
  const codex = createScriptedCodexProcess([
    { id: 'agenai-codex-1', result: { userAgent: 'codex_cli_rs/0.167.2' } },
    { id: 'agenai-codex-2', result: { config: {} } },
    { id: 'agenai-codex-3', result: { requirements: null } },
    { id: 'agenai-codex-4', result: { thread: { id: THREAD_ID } } },
  ]);
  const harness = await createCodexTestInstance({ processes: [codex] });
  t.after(() => harness.dispose());
  const opening = codexSessionInput(harness, {
    sessionId: SESSION_ID, configuration: codexTestConfiguration('codex-usage-configuration'),
  });
  const { resumption } = harness.adapter;
  if (options.resume && resumption.kind !== 'supported') assert.fail('Codex sessions must resume.');
  const session = options.resume && resumption.kind === 'supported'
    ? await resumption.resumeSession({ ...opening, binding: { conversationId: parseAgentProviderConversationId(THREAD_ID) } })
    : await harness.adapter.createSession(opening);
  let sequence = 0;
  const start = (messages: (nativeTurnId: string) => readonly CodexAppServerInboundMessage[]) => {
    sequence++;
    const nativeTurnId = `native-usage-${sequence}`;
    codex.push({ id: `agenai-codex-${sequence + 4}`, result: { turn: { id: nativeTurnId } } });
    for (const message of messages(nativeTurnId)) codex.push(message);
    return session.startTurn({
      turnId: parseAgentTurnId(`usage-turn-${sequence}`),
      interactionMode: 'default',
      parts: [{ type: 'text', text: 'Report usage.' }],
    });
  };
  return {
    codex,
    session,
    capabilities: harness.instance.capabilities,
    start,
    async run(messages: (nativeTurnId: string) => readonly CodexAppServerInboundMessage[]) {
      return Array.fromAsync(start(messages).outputs);
    },
  };
}

// ------------------------------------------------------------------------------------------------
//                Ledger Admission
// ------------------------------------------------------------------------------------------------

export const events = (outputs: readonly AgentProviderOutput[]): AgentEvent[] =>
  outputs.flatMap((output) => output.kind === 'event' ? [output.event] : []);
export const usageEvents = (outputs: readonly AgentProviderOutput[]): AgentUsageObservedEvent[] =>
  events(outputs).filter((event): event is AgentUsageObservedEvent => event.type === 'usage.observed');

export function summarize(observed: readonly AgentUsageObservedEvent[]) {
  let ledger = createTokenUsageLedger({ sessionId: SESSION_ID });
  for (const event of observed) {
    const admission = admitTokenUsageEvent(ledger, event);
    if (admission.status !== 'recorded') assert.fail(`usage was not recorded: ${JSON.stringify(admission)}`);
    ledger = admission.ledger;
  }
  const summary = summarizeTokenUsageView(ledger, observed[0]!.payload.view.viewId);
  assert.ok(summary);
  return summary;
}

const UNSUPPORTED = { kind: 'unavailable', reasons: ['unsupported'] } as const;
export function counters({ input, cached, output, reasoning }: Totals, count: (value: number) => unknown = (value) => ({ kind: 'exact', value }),
  subset: (value: number) => unknown = (value) => value === 0
    ? { kind: 'unavailable', reasons: ['not_reported'] }
    : { kind: 'at_least', value, reasons: ['not_reported'] }) {
  return {
    inputTokens: count(input), cacheReadInputTokens: subset(cached),
    cacheCreationInputTokens: UNSUPPORTED, cacheCreationFiveMinuteInputTokens: UNSUPPORTED, cacheCreationOneHourInputTokens: UNSUPPORTED,
    outputTokens: count(output), reasoningOutputTokens: subset(reasoning), modelCalls: UNSUPPORTED, turns: UNSUPPORTED,
  };
}
export const atLeast = (...reasons: string[]) => (value: number) => ({ kind: 'at_least', value, reasons });
export const unknownOrigin = () => ({ kind: 'unavailable', reasons: ['origin_unknown'] });
