// ------------------------------------------------------------------------------------------------
//                adapterTestHarness.ts - Session-owned neutral Codex test operations
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";

import type {
  AgentProviderAdapter,
  AgentValidatedProviderAdapter,
  AgentProviderInterruptTurnInput,
  AgentProviderOperationResult,
  AgentProviderResolveRequestInput,
  AgentProviderStartTurnInput,
  AgentProviderSession,
  AgentProviderSessionContext,
} from "@agen-ai/agent-runtime";

// ------------------------------------------------------------------------------------------------
//                Test Inputs
// ------------------------------------------------------------------------------------------------

export type CodexAdapterTestTurnInput = AgentProviderSessionContext &
  AgentProviderStartTurnInput;
export type CodexAdapterTestResolveInput = AgentProviderSessionContext &
  AgentProviderResolveRequestInput;
export type CodexAdapterTestInterruptInput = AgentProviderSessionContext &
  AgentProviderInterruptTurnInput;

function sessionContext(input: AgentProviderSessionContext) {
  return {
    sessionId: input.sessionId,
    workingDirectory: input.workingDirectory,
    configuration: input.configuration,
    onBindingCreated: () => undefined,
    ...(input.signal ? { signal: input.signal } : {}),
  };
}

function turnInput(input: AgentProviderStartTurnInput): AgentProviderStartTurnInput {
  return {
    turnId: input.turnId,
    interactionMode: input.interactionMode,
    parts: input.parts,
    ...(input.summary !== undefined ? { summary: input.summary } : {}),
    ...(input.deadlineAt !== undefined ? { deadlineAt: input.deadlineAt } : {}),
    ...(input.signal ? { signal: input.signal } : {}),
  };
}

// ------------------------------------------------------------------------------------------------
//                Session-Owned Operations
// ------------------------------------------------------------------------------------------------

type CodexTestAdapter = AgentProviderAdapter | AgentValidatedProviderAdapter;

const sessions = new WeakMap<
  CodexTestAdapter,
  Map<string, Promise<AgentProviderSession>>
>();

function sessionKey(input: AgentProviderSessionContext): string {
  return input.sessionId;
}

export function openCodexAdapterSession(
  adapter: CodexTestAdapter,
  input: AgentProviderSessionContext,
): Promise<AgentProviderSession> {
  let adapterSessions = sessions.get(adapter);
  if (!adapterSessions) {
    adapterSessions = new Map();
    sessions.set(adapter, adapterSessions);
  }
  const key = sessionKey(input);
  const existing = adapterSessions.get(key);
  if (existing) return existing;

  const opening = Promise.resolve(adapter.createSession(sessionContext(input)));
  adapterSessions.set(key, opening);
  void opening.catch(() => {
    if (adapterSessions?.get(key) === opening) adapterSessions.delete(key);
  });
  return opening;
}

export async function startCodexAdapterTurn(
  adapter: CodexTestAdapter,
  input: CodexAdapterTestTurnInput,
): Promise<import('@agen-ai/agent-runtime').AgentProviderTurnExecution> {
  const session = await openCodexAdapterSession(adapter, input);
  return session.startTurn(turnInput(input));
}

export async function interruptCodexAdapterTurn(
  adapter: CodexTestAdapter,
  input: CodexAdapterTestInterruptInput,
): Promise<AgentProviderOperationResult> {
  const session = await openCodexAdapterSession(adapter, input);
  assert.equal(session.interruption.kind, "supported");
  return session.interruption.interruptTurn({
    turnId: input.turnId,
    reason: input.reason,
    ...(input.requestedAt ? { requestedAt: input.requestedAt } : {}),
    ...(input.signal ? { signal: input.signal } : {}),
  });
}

export async function closeCodexAdapterSession(
  adapter: CodexTestAdapter,
  input: AgentProviderSessionContext,
): Promise<void> {
  const key = sessionKey(input);
  const adapterSessions = sessions.get(adapter);
  const session = await openCodexAdapterSession(adapter, input);
  try {
    await session.close({
      reason: "other",
      ...(input.signal ? { signal: input.signal } : {}),
    });
  } finally {
    adapterSessions?.delete(key);
  }
}
