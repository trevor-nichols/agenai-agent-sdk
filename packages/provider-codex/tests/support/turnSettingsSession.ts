// ------------------------------------------------------------------------------------------------
//                turnSettingsSession.ts - A session whose thread and own Codex configuration each test scripts - Dependencies: codexHarness, fixesProbedInstance
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import type test from 'node:test';

import { parseAgentProviderConversationId, parseAgentTurnId, type AgentEvent } from '@agen-ai/agent-protocol';
import type { AgentProviderSession } from '@agen-ai/agent-runtime';

import type { CodexProviderOptions } from '../../src/node/index.js';
import type { CodexAppServerInboundMessage, CodexAppServerRequest, CodexJsonObject, CodexJsonRpcId } from '../../src/node/protocol.js';
import { CODEX_EFFECTIVE_CONFIGURATION, createScriptedCodexProcess, type ScriptedCodexProcess } from '../../src/testing/index.js';
import { codexSessionInput } from './codexHarness.js';
import { materializeProbedCodexInstance } from './fixesProbedInstance.js';
import { readProviderOutputs } from './providerExecutionReader.js';
import { codexTestConfiguration } from './testConfiguration.js';

export const THREAD = 'thread-turn-settings';
const USER_AGENT = { userAgent: 'codex_cli_rs/0.167.2 (Ubuntu 24.4.0; x86_64) unknown' };
export const UNSET = CODEX_EFFECTIVE_CONFIGURATION.cases.unset.configRead;

export const completedTurn = (requestId: CodexJsonRpcId, turnId: string): CodexAppServerInboundMessage[] => [
  { id: requestId, result: { turn: { id: turnId, items: [], status: 'inProgress' } } },
  { method: 'turn/started', params: { threadId: THREAD, turn: { id: turnId, items: [], status: 'inProgress' } } },
  { method: 'turn/completed', params: { threadId: THREAD, turn: { id: turnId, items: [], status: 'completed' } } },
];

export type TurnStartAnswer = CodexAppServerInboundMessage[] | 'exit';
/** Codex's answer to one `config/read`, or none at all. */
export type ConfigReadAnswer = Readonly<{ result: CodexJsonObject } | { error: { code: number; message: string } }> | 'unanswered';

/** The settings Codex stores on the thread, across the session's processes; `effort` is `null` for none of its own. */
export interface StoredThread { approvalPolicy: string; sandbox: string; model: string; effort: string | null }

const SANDBOX_TYPES: Readonly<Record<string, string>> = { 'read-only': 'readOnly', 'workspace-write': 'workspaceWrite', 'danger-full-access': 'dangerFullAccess' };

/**
 * Each process of one session; every `turn/start` across them gets `turnStart(n)`, `exit` once it is read,
 * and every `config/read` gets `configRead(n)`. As Codex 0.167.2 does, the thread keeps what a start, resume,
 * turn or settings update sent, and `thread/resume` answers with it; `thread` is that store.
 */
export function sessionProcesses(
  turnStart: (count: number, id: CodexJsonRpcId) => TurnStartAnswer,
  configRead: (count: number) => ConfigReadAnswer = () => ({ result: UNSET }),
  thread: StoredThread = { approvalPolicy: 'on-request', sandbox: 'read-only', model: 'gpt-6.1-sol', effort: null },
  resumeError: (count: number) => Readonly<{ code: number; message: string }> | undefined = () => undefined,
) {
  let turnStarts = 0;
  let configReads = 0;
  let resumes = 0;
  const keep = (params: CodexJsonObject | undefined) => {
    if (typeof params?.approvalPolicy === 'string') thread.approvalPolicy = params.approvalPolicy;
    if (typeof params?.sandbox === 'string') thread.sandbox = params.sandbox;
    if (typeof params?.model === 'string') thread.model = params.model;
    if (typeof params?.effort === 'string') thread.effort = params.effort;
  };
  return Object.assign(() => createScriptedCodexProcess([], (message, codex) => {
    if (!('id' in message) || !('method' in message)) return;
    if (message.method === 'config/read') {
      const answer = configRead(++configReads);
      if (answer !== 'unanswered') codex.push({ id: message.id, ...answer } as CodexAppServerInboundMessage);
      return;
    }
    if (message.method === 'thread/resume') {
      const error = resumeError(++resumes);
      if (error) { codex.push({ id: message.id, error } as CodexAppServerInboundMessage); return; }
    }
    if (message.method !== 'turn/start') {
      keep(message.params);
      const result: CodexJsonObject = message.method === 'thread/resume'
        ? { thread: { id: THREAD }, approvalPolicy: thread.approvalPolicy, sandbox: { type: SANDBOX_TYPES[thread.sandbox]! }, model: thread.model, reasoningEffort: thread.effort }
        : message.method === 'thread/start' ? { thread: { id: THREAD } } : USER_AGENT;
      codex.push({ id: message.id, result });
      return;
    }
    keep(message.params);
    const answer = turnStart(++turnStarts, message.id);
    if (answer === 'exit') codex.exit(1);
    else for (const reply of answer) codex.push(reply);
  }), { thread });
}

export const sent = (processes: readonly ScriptedCodexProcess[], method: string) => processes.flatMap((codex) => codex.sentMessages.filter(
  (message): message is CodexAppServerRequest => 'method' in message && 'id' in message && message.method === method))
  .map(({ params }) => params ?? {});

export async function runTurn(session: AgentProviderSession, turnId: string, signal?: AbortSignal): Promise<AgentEvent[]> {
  const outputs = readProviderOutputs(session.startTurn({
    turnId: parseAgentTurnId(turnId), interactionMode: 'default', parts: [{ type: 'text', text: 'Continue.' }],
    ...(signal === undefined ? {} : { signal }),
  }).outputs);
  const events: AgentEvent[] = [];
  for await (const output of outputs) if (output.kind === 'event') events.push(output.event);
  return events;
}

/** The session's own Codex configuration (its project layers) setting `configured`, as `config/read` returns it. */
export const projectConfiguration = (configured: CodexJsonObject): ConfigReadAnswer => ({ result: { ...UNSET, config: { ...UNSET.config, ...configured } } });
export const UNREADABLE: ConfigReadAnswer = { error: { code: -32603, message: 'Invalid configuration: config.toml could not be parsed.' } };

export interface ScriptedSessionInput {
  /** Answers each `config/read` of the session's own Codex configuration. */
  readonly configRead: (count: number) => ConfigReadAnswer;
  /** Answers each `turn/start`; every turn completes by default. */
  readonly turnStart?: (count: number, id: CodexJsonRpcId) => TurnStartAnswer;
  /** Codex's refusal of the `n`th `thread/resume`, if it refuses it; none by default. */
  readonly resumeError?: (count: number) => Readonly<{ code: number; message: string }> | undefined;
  /** The instance's catalog read. */
  readonly catalog?: CodexJsonObject;
  readonly options?: Omit<CodexProviderOptions, 'spawn'>;
}

/**
 * A thread `opening` with `chosen`: resumed from what Codex stored, or started by the session, whose own Codex
 * configuration and turns `input` scripts; its first turn has run.
 */
export async function scriptedSession(t: test.TestContext, name: string, opening: 'resumed' | 'started', chosen: Readonly<Record<string, string>>, input: ScriptedSessionInput) {
  const processes = sessionProcesses(input.turnStart ?? ((count, id) => completedTurn(id, `turn-${count}`)), input.configRead, undefined, input.resumeError);
  const harness = await materializeProbedCodexInstance({
    probeAnswers: { 'config/read': input.catalog ?? UNSET },
    session: processes,
    ...(input.options === undefined ? {} : { options: input.options }),
  });
  t.after(() => harness.dispose());
  assert.equal(harness.adapter.resumption.kind, 'supported');
  if (harness.adapter.resumption.kind !== 'supported') throw new Error('Codex sessions must resume.');
  const { sessionId, workingDirectory } = codexSessionInput(harness);
  const configuration = codexTestConfiguration(`turn-settings-${name}`, chosen);
  const session = opening === 'resumed'
    ? await harness.adapter.resumption.resumeSession({ sessionId, workingDirectory, configuration, binding: { conversationId: parseAgentProviderConversationId(THREAD) } })
    : await harness.adapter.createSession({ sessionId, workingDirectory, configuration, onBindingCreated() {} });
  t.after(() => session.close({ reason: 'other' }));
  await runTurn(session, `turn-settings-${name}-1`);
  return { harness, session, workingDirectory, thread: processes.thread };
}

/** A thread resumed with `chosen`, whose session's own Codex configuration answers each `config/read` with `configRead(n)`. */
export function resumedWithProjectConfiguration(
  t: test.TestContext,
  name: string,
  chosen: Readonly<Record<string, string>>,
  configRead: (count: number) => ConfigReadAnswer,
  catalog: CodexJsonObject = UNSET,
  options?: Omit<CodexProviderOptions, 'spawn'>,
) {
  return scriptedSession(t, name, 'resumed', chosen, { configRead, catalog, ...(options === undefined ? {} : { options }) });
}
