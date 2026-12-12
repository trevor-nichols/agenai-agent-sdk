// ------------------------------------------------------------------------------------------------
//                turnPlanCodex.ts - A Codex with collaboration-mode presets on the scripted app-server - Dependencies: codexHarness, testing
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';

import {
  parseAgentProviderConversationId,
  parseAgentProviderHistoryAnchor,
  parseAgentSessionId,
  parseAgentTurnId,
  type AgentSessionConfiguration,
  type AgentTurnInteractionMode,
} from '@agen-ai/agent-protocol';
import type { AgentProviderSession } from '@agen-ai/agent-runtime';

import type { CodexAppServerInboundMessage, CodexJsonObject, CodexJsonRpcId, CodexJsonValue } from '../../src/node/protocol.js';
import { createScriptedCodexProcess, type ScriptedCodexProcess } from '../../src/testing/index.js';
import { codexSessionInput, createCodexTestInstance } from './codexHarness.js';
import { readProviderOutputs, settleWithin } from './providerExecutionReader.js';

export const THREAD = 'thread-plan';
export const MODEL = 'gpt-6.1-sol';
export const BUILT_IN = 'Codex reports the text of the built-in instructions for the mode.';
export const PLAN_PRESET = { name: 'Plan', mode: 'plan', model: null, reasoning_effort: 'medium' } as const;
export const DEFAULT_PRESET = { name: 'Default', mode: 'default', model: null, reasoning_effort: null } as const;
/** codex-cli 0.167.2's `collaborationMode/list`, as recorded. */
const PRESETS: CodexJsonValue = { data: [PLAN_PRESET, DEFAULT_PRESET] };
export const UNKNOWN_LIST = { code: -32600, message: 'Invalid request: unknown variant `collaborationMode/list`, expected one of `initialize`, `thread/start`, `turn/start`' };
export const UNKNOWN_UPDATE = { code: -32600, message: 'Invalid request: unknown variant `thread/settings/update`, expected one of `initialize`, `thread/start`, `turn/start`' };

export const mode = (name: string, model: string, effort: string | null, instructions: string | null = null) =>
  ({ mode: name, settings: { model, reasoning_effort: effort, developer_instructions: instructions } });

export interface PlanCodex {
  /** What `collaborationMode/list` answers: a result, or a JSON-RPC error. */
  readonly list?: Readonly<{ result: CodexJsonValue } | { error: Readonly<{ code: number; message: string }> }>;
  readonly resumed?: CodexJsonObject;
  /** Sent on the first turn before it completes, as Codex sends a change another client made. */
  readonly firstTurn?: readonly CodexAppServerInboundMessage[];
  /** The `turn/start` (counting from 1) Codex answers with an error. */
  readonly refusedTurn?: number;
  /** The JSON-RPC error `thread/settings/update` answers with instead of accepting the change. */
  readonly settingsUpdate?: Readonly<{ code: number; message: string }>;
  /** Started when `thread/settings/update` arrives; Codex answers it once this settles. */
  readonly settingsUpdateAnswer?: () => Promise<void>;
  /** Codex never answers `collaborationMode/list`. */
  readonly listUnanswered?: true;
  /** `thread/start` reports no model. */
  readonly startedWithoutModel?: true;
}

const HISTORY = [{ id: 'turn-1', status: 'completed' }, { id: 'turn-2', status: 'completed' }];
const SOURCE_THREAD = { id: 'thread-plan-source', sessionId: 'native-session-1', forkedFromId: null, turns: HISTORY };
const CHILD_THREAD = { id: THREAD, sessionId: THREAD, forkedFromId: SOURCE_THREAD.id, turns: HISTORY };

/**
 * Codex 0.167.2: a `turn/start`'s `collaborationMode` is reported in `thread/settings/updated` before its
 * receipt; `thread/settings/update` answers once it queued the change, which is reported once applied.
 */
export function planCodex(script: PlanCodex = {}): ScriptedCodexProcess {
  let turns = 0;
  return createScriptedCodexProcess([], (message, codex) => {
    if (!('method' in message) || !('id' in message)) return;
    const { id, method } = message as { id: CodexJsonRpcId; method: string };
    const params = (message.params ?? {}) as CodexJsonObject;
    const sent = params.collaborationMode as { mode: string; settings: CodexJsonObject } | undefined;
    const report = () => sent && codex.push({ method: 'thread/settings/updated', params: { threadId: THREAD, threadSettings: {
      collaborationMode: { mode: sent.mode, settings: { ...sent.settings, developer_instructions: sent.settings.developer_instructions ?? BUILT_IN } },
      model: sent.settings.model, effort: sent.settings.reasoning_effort ?? null,
    } } });
    if (method === 'thread/settings/update') {
      const answer = () => {
        codex.push(script.settingsUpdate ? { id, error: script.settingsUpdate } : { id, result: {} });
        if (!script.settingsUpdate) report();
      };
      if (script.settingsUpdateAnswer) void script.settingsUpdateAnswer().then(answer);
      else answer();
    }
    if (method === 'initialize') codex.push({ id, result: { userAgent: 'codex_cli_rs/0.167.2' } });
    else if (method === 'config/read') codex.push({ id, result: { config: {} } });
    else if (method === 'configRequirements/read') codex.push({ id, result: { requirements: null } });
    if (method === 'thread/start') codex.push({ id, result: { thread: { id: THREAD }, ...script.startedWithoutModel ? {} : { model: MODEL }, reasoningEffort: null } });
    if (method === 'thread/resume') codex.push({ id, result: { thread: { id: THREAD }, ...script.resumed } });
    // Codex forks a thread in its default mode, and its response reports no mode.
    if (method === 'thread/fork') codex.push({ id, result: { thread: CHILD_THREAD, model: MODEL, reasoningEffort: null } });
    if (method === 'thread/read') codex.push({ id, result: { thread: params.threadId === THREAD ? CHILD_THREAD : SOURCE_THREAD } });
    if (method === 'collaborationMode/list' && !script.listUnanswered) codex.push({ id, ...script.list ?? { result: PRESETS } } as CodexAppServerInboundMessage);
    if (method !== 'turn/start') return;
    const turnId = `turn-${++turns}`;
    if (turns === script.refusedTurn) {
      codex.push({ id, error: { code: -32602, message: 'Invalid params: the turn was refused.' } });
      return;
    }
    report();
    codex.push({ id, result: { turn: { id: turnId, items: [], status: 'inProgress' } } });
    codex.push({ method: 'turn/started', params: { threadId: THREAD, turn: { id: turnId, items: [], status: 'inProgress' } } });
    for (const extra of turns === 1 ? script.firstTurn ?? [] : []) codex.push(extra);
    codex.push({ method: 'turn/completed', params: { threadId: THREAD, turn: { id: turnId, items: [], status: 'completed' } } });
  });
}

// ------------------------------------------------------------------------------------------------
//                Sessions
// ------------------------------------------------------------------------------------------------

async function instance(t: TestContext, codex: ScriptedCodexProcess) {
  const harness = await createCodexTestInstance({ processes: [codex] });
  t.after(() => harness.dispose());
  return harness;
}

export async function openSession(t: TestContext, codex: ScriptedCodexProcess, configuration?: AgentSessionConfiguration) {
  const harness = await instance(t, codex);
  const session = await harness.adapter.createSession(codexSessionInput(harness, configuration ? { configuration } : {}));
  t.after(() => session.close({ reason: 'other' }));
  return session;
}

export async function resumeSession(t: TestContext, codex: ScriptedCodexProcess) {
  const harness = await instance(t, codex);
  assert.ok(harness.adapter.resumption.kind === 'supported');
  const session = await harness.adapter.resumption.resumeSession({
    ...codexSessionInput(harness), binding: { conversationId: parseAgentProviderConversationId(THREAD) },
  });
  t.after(() => session.close({ reason: 'other' }));
  return session;
}

export async function branchSession(t: TestContext, codex: ScriptedCodexProcess) {
  const harness = await instance(t, codex);
  assert.ok(harness.adapter.branching.kind === 'through_turn');
  const session = await harness.adapter.branching.branchSession({
    ...codexSessionInput(harness, { sessionId: 'codex-plan-branch' }),
    onBindingCreated: () => undefined,
    source: {
      sessionId: parseAgentSessionId('codex-plan-source'),
      binding: { conversationId: parseAgentProviderConversationId(SOURCE_THREAD.id) },
      throughTurn: { turnId: parseAgentTurnId('codex-plan-source-turn'), historyAnchor: parseAgentProviderHistoryAnchor('turn-2') },
    },
  });
  t.after(() => session.close({ reason: 'other' }));
  return session;
}

// ------------------------------------------------------------------------------------------------
//                Turns And What Reached Codex
// ------------------------------------------------------------------------------------------------

export const startPlanTurn = (session: AgentProviderSession, index: number, interactionMode: AgentTurnInteractionMode) =>
  session.startTurn({ turnId: parseAgentTurnId(`codex-plan-${index}`), interactionMode, parts: [{ type: 'text', text: 'Plan the parser.' }] });

/** Runs one turn per mode, in order, each to its end; the errors failed turns ended with, and each turn's warnings and terminal. */
export async function runTurnEndings(session: AgentProviderSession, modes: readonly AgentTurnInteractionMode[]) {
  const failures: unknown[] = [];
  const endings: string[][] = [];
  for (const [index, interactionMode] of modes.entries()) {
    const ending: string[] = [];
    endings.push(ending);
    const read = async () => {
      for await (const output of readProviderOutputs(startPlanTurn(session, index, interactionMode).outputs)) {
        if (output.kind !== 'event') continue;
        if (output.event.type === 'runtime.warning') ending.push(output.event.payload.code);
        if (output.event.type === 'turn.completed') ending.push(output.event.type);
      }
    };
    await settleWithin(read().catch((error: unknown) => { failures.push(error); }), `turn ${index} to end`);
  }
  return { failures, endings };
}
export const runTurns = async (session: AgentProviderSession, modes: readonly AgentTurnInteractionMode[]) =>
  (await runTurnEndings(session, modes)).failures;

export const requests = (codex: ScriptedCodexProcess) =>
  codex.sentMessages.flatMap((message) => 'method' in message && 'id' in message ? [message] : []);
/** Each turn's `collaborationMode`, or `nothing` when the turn sent none. */
export const sentModes = (codex: ScriptedCodexProcess) => requests(codex)
  .flatMap((message) => message.method === 'turn/start' ? [message.params?.collaborationMode ?? 'nothing'] : []);
/** Each `thread/settings/update`'s `collaborationMode`. */
export const returnedModes = (codex: ScriptedCodexProcess) => requests(codex)
  .flatMap((message) => message.method === 'thread/settings/update' ? [message.params?.collaborationMode] : []);
const PLAN_METHODS = new Set(['collaborationMode/list', 'turn/start', 'thread/settings/update']);
export const listsAndTurns = (codex: ScriptedCodexProcess) =>
  requests(codex).flatMap((message) => PLAN_METHODS.has(message.method) ? [message.method] : []);
