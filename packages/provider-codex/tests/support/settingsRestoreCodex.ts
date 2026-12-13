// ------------------------------------------------------------------------------------------------
//                settingsRestoreCodex.ts - A scripted Codex keeping one thread's settings across its processes - Dependencies: fixesProbedInstance, testing
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';

import { parseAgentProviderConversationId, parseAgentTurnId } from '@agen-ai/agent-protocol';
import type { ProviderDiagnostic } from '@agen-ai/provider-kit';

import type { CodexAppServerRequest, CodexJsonObject, CodexJsonValue } from '../../src/node/protocol.js';
import { CODEX_EFFECTIVE_CONFIGURATION, createScriptedCodexProcess, type ScriptedCodexProcess } from '../../src/testing/index.js';
import { codexSessionInput } from './codexHarness.js';
import { applySelection } from './effectiveConfigurationInstance.js';
import { materializeProbedCodexInstance } from './fixesProbedInstance.js';
import { readProviderOutputs, settleWithin } from './providerExecutionReader.js';
import { codexTestConfiguration } from './testConfiguration.js';

export const THREAD = 'thread-restore';
export const REQUEST_TIMEOUT_MS = 200;

/** One thread's settings as Codex reports them; Codex keeps them for the thread across its processes. */
export interface ThreadSettings {
  approvalPolicy: string;
  approvalsReviewer: string;
  model: string;
  reasoningEffort: string | null;
  sandbox: string;
  activePermissionProfile: string | null;
}

/** What Codex creates a thread with when the opening sends nothing. */
export const CREATED_THREAD: Readonly<ThreadSettings> = Object.freeze({
  approvalPolicy: 'on-request', approvalsReviewer: 'user', model: 'gpt-6.1-sol', reasoningEffort: 'medium', sandbox: 'readOnly', activePermissionProfile: ':read-only',
});

export interface RestoreCodexScript {
  /** What `thread/start` creates the thread with, or what an earlier session left on it. */
  readonly thread: ThreadSettings;
  /** The session's own Codex configuration, as `config/read` reports it. */
  readonly config?: CodexJsonObject;
  /** How `thread/settings/update` is answered: accepted, never, or with this JSON-RPC error. */
  readonly update?: 'accept' | 'silent' | Readonly<{ code: number; message: string }>;
}

const SANDBOX_TYPES: Readonly<Record<string, string>> = { 'read-only': 'readOnly', 'workspace-write': 'workspaceWrite', 'danger-full-access': 'dangerFullAccess' };
const PROFILE_SANDBOXES: Readonly<Record<string, string>> = { ':read-only': 'readOnly', ':workspace': 'workspaceWrite', ':danger-full-access': 'dangerFullAccess' };

/** A profile decides the thread's sandbox, and a sandbox mode leaves the thread without a profile. */
function apply(thread: ThreadSettings, params: CodexJsonObject): void {
  if (typeof params.approvalPolicy === 'string') thread.approvalPolicy = params.approvalPolicy;
  if (typeof params.approvalsReviewer === 'string') thread.approvalsReviewer = params.approvalsReviewer;
  if (typeof params.model === 'string') thread.model = params.model;
  if (typeof params.effort === 'string') thread.reasoningEffort = params.effort;
  if (typeof params.permissions === 'string') {
    thread.activePermissionProfile = params.permissions;
    thread.sandbox = PROFILE_SANDBOXES[params.permissions] ?? thread.sandbox;
  }
  if (typeof params.sandbox === 'string') {
    thread.sandbox = SANDBOX_TYPES[params.sandbox] ?? params.sandbox;
    thread.activePermissionProfile = null;
  }
}

const reported = (thread: ThreadSettings): CodexJsonValue => ({
  thread: { id: THREAD },
  approvalPolicy: thread.approvalPolicy,
  approvalsReviewer: thread.approvalsReviewer,
  model: thread.model,
  reasoningEffort: thread.reasoningEffort,
  sandbox: { type: thread.sandbox },
  activePermissionProfile: thread.activePermissionProfile === null ? null : { id: thread.activePermissionProfile, extends: null },
});

function restoreCodex(script: RestoreCodexScript): ScriptedCodexProcess {
  return createScriptedCodexProcess([], (message, codex) => {
    if (!('method' in message) || !('id' in message)) return;
    const { id, method } = message;
    const params = (message.params ?? {}) as CodexJsonObject;
    if (method === 'thread/start' || method === 'thread/resume') {
      apply(script.thread, params);
      codex.push({ id, result: reported(script.thread) });
    } else if (method === 'config/read') {
      codex.push({ id, result: { config: { ...CODEX_EFFECTIVE_CONFIGURATION.cases.unset.configRead.config, ...script.config }, origins: {} } });
    } else if (method === 'thread/settings/update') {
      const { update = 'accept' } = script;
      if (update === 'accept') apply(script.thread, params);
      if (update !== 'silent') codex.push(update === 'accept' ? { id, result: {} } : { id, error: update });
    } else if (method === 'turn/start') {
      apply(script.thread, params);
      const turn = { id: `turn-${String(id)}`, items: [], status: 'inProgress' };
      codex.push({ id, result: { turn } });
      codex.push({ method: 'turn/started', params: { threadId: THREAD, turn } });
      codex.push({ method: 'turn/completed', params: { threadId: THREAD, turn: { ...turn, status: 'completed' } } });
    } else codex.push({ id, result: { userAgent: 'codex_cli_rs/0.167.2' } });
  });
}

/** A session on the scripted thread, created or resumed with `chosen`; each turn or close is awaited. */
export async function restoreSession(t: TestContext, opening: 'start' | 'resume', chosen: Readonly<Record<string, string>>, script: RestoreCodexScript) {
  const diagnostics: ProviderDiagnostic[] = [];
  const harness = await materializeProbedCodexInstance({
    session: () => restoreCodex(script),
    options: { onDiagnostic: (diagnostic) => diagnostics.push(diagnostic), limits: { requestTimeoutMs: REQUEST_TIMEOUT_MS } },
  });
  t.after(() => harness.dispose());
  const { sessionId, workingDirectory } = codexSessionInput(harness);
  const input = { sessionId, workingDirectory, configuration: codexTestConfiguration('codex-restore', chosen), onBindingCreated() {} };
  const { resumption } = harness.adapter;
  assert.equal(resumption.kind, 'supported');
  const session = opening === 'start' || resumption.kind !== 'supported'
    ? await harness.adapter.createSession(input)
    : await resumption.resumeSession({ ...input, binding: { conversationId: parseAgentProviderConversationId(THREAD) } });
  let turns = 0;
  const requests = (codex: ScriptedCodexProcess) =>
    codex.sentMessages.filter((message): message is CodexAppServerRequest => 'method' in message && 'id' in message);
  return {
    harness,
    async turn() {
      turns += 1;
      await Array.fromAsync(readProviderOutputs(session.startTurn({
        turnId: parseAgentTurnId(`codex-restore-turn-${turns}`), interactionMode: 'default', parts: [{ type: 'text', text: 'Tidy the tests.' }],
      }).outputs));
    },
    choose: (key: string, optionId: string) => applySelection(session, key, optionId),
    close: () => settleWithin(session.close({ reason: 'other' }), 'the session to close'),
    /** Every `thread/settings/update` each Codex process was sent, without its thread id. */
    updates: () => harness.sessions.map((codex) => requests(codex).flatMap(({ method, params }) => {
      if (method !== 'thread/settings/update') return [];
      const { threadId, ...sent } = params ?? {};
      assert.equal(threadId, THREAD);
      return [sent];
    })),
    lastMethod: () => requests(harness.sessions.at(-1)!).at(-1)?.method,
    reasons: () => diagnostics.map(({ reasonCode }) => reasonCode),
  };
}
