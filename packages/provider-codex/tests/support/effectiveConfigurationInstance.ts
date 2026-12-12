// ------------------------------------------------------------------------------------------------
//                effectiveConfigurationInstance.ts - A Codex instance on a recorded configuration whose threads keep their settings
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';

import {
  parseAgentInstanceId,
  parseAgentProviderConversationId,
  parseAgentProviderHistoryAnchor,
  parseAgentProviderKey,
  parseAgentSessionId,
  parseAgentTurnId,
  type AgentConfigurationCatalog,
  type AgentEvent,
  type AgentSessionConfiguration,
} from '@agen-ai/agent-protocol';
import { createAgentProviderRegistry, type AgentProviderSession } from '@agen-ai/agent-runtime';
import type { ProviderDisplayPolicy } from '@agen-ai/provider-kit';

import { createCodexProviderDriver } from '../../src/node/index.js';
import type { CodexAppServerRequest, CodexJsonObject, CodexJsonValue } from '../../src/node/protocol.js';
import {
  CODEX_EFFECTIVE_CONFIGURATION,
  CODEX_RECORDED_USER_AGENT,
  createScriptedCodexProcess,
  type ScriptedCodexProcess,
} from '../../src/testing/index.js';
import { readProviderOutputs } from './providerExecutionReader.js';
import { codexRecordedProcess, type CodexRecordedCase, type CodexRecordedProcessOptions } from './recordedAppServer.js';

const INSTANCE_ID = parseAgentInstanceId('codex-effective-configuration');
const THREAD_ID = 'thread-effective';
const FORK_ID = 'thread-effective-fork';

/** What `thread/start` reports Codex resolved for a fresh, untrusted workspace with no configuration. */
export const FRESH_THREAD_SETTINGS = Object.freeze({
  approvalPolicy: 'on-request', approvalsReviewer: 'user', sandbox: { type: 'readOnly', networkAccess: false },
  model: 'gpt-6.1-sol', reasoningEffort: null,
});

// ------------------------------------------------------------------------------------------------
//                Native Threads
// ------------------------------------------------------------------------------------------------

interface NativeThread { settings: CodexJsonObject; readonly turns: string[]; readonly forkedFromId: string | null }

const SANDBOX_TYPES: Readonly<Record<string, string>> = { 'read-only': 'readOnly', 'workspace-write': 'workspaceWrite', 'danger-full-access': 'dangerFullAccess' };
const KEPT_PARAMS = [['approvalPolicy', 'approvalPolicy'], ['approvalsReviewer', 'approvalsReviewer'], ['model', 'model'], ['effort', 'reasoningEffort']] as const;

/** Codex keeps every value a request sends on the thread, for its later turns, resumes and forks. */
function keepSent(thread: NativeThread, params: CodexJsonObject) {
  for (const [param, setting] of KEPT_PARAMS) {
    if (params[param] !== undefined) thread.settings = { ...thread.settings, [setting]: params[param] };
  }
  if (typeof params.sandbox === 'string') {
    thread.settings = { ...thread.settings, sandbox: { type: SANDBOX_TYPES[params.sandbox]!, networkAccess: false }, activePermissionProfile: null };
  }
  if (typeof params.permissions === 'string') {
    thread.settings = { ...thread.settings, activePermissionProfile: { id: params.permissions, extends: null } };
  }
}

const threadRead = (id: string, thread: NativeThread) => ({ thread: {
  id, sessionId: id, forkedFromId: thread.forkedFromId, turns: thread.turns.map((turn) => ({ id: turn, status: 'completed' })),
} });

/**
 * One app-server process per session; its threads, like Codex's, outlive the process. The session shares
 * the catalog's working directory, so its `config/read` reports the same configuration.
 */
function sessionProcess(
  requests: CodexAppServerRequest[],
  threads: Map<string, NativeThread>,
  startSettings: CodexJsonObject,
  configRead: CodexJsonValue,
) {
  return createScriptedCodexProcess([], (message, codex) => {
    if (!('id' in message) || !('method' in message)) return;
    requests.push(message);
    const params = message.params ?? {};
    const threadId = String(params.threadId ?? THREAD_ID);
    if (message.method === 'thread/start') threads.set(THREAD_ID, { settings: startSettings, turns: [], forkedFromId: null });
    if (message.method === 'thread/fork') {
      const source = threads.get(threadId)!;
      threads.set(FORK_ID, { settings: source.settings, turns: source.turns.slice(0, source.turns.indexOf(String(params.lastTurnId)) + 1), forkedFromId: threadId });
    }
    const resultThreadId = message.method === 'thread/fork' ? FORK_ID : threadId;
    const thread = threads.get(resultThreadId);
    if (message.method === 'turn/start' && thread) {
      keepSent(thread, params);
      const turn = { id: `native-turn-${requests.filter(({ method }) => method === 'turn/start').length}` };
      thread.turns.push(turn.id);
      codex.push({ id: message.id, result: { turn } });
      codex.push({ method: 'turn/started', params: { threadId, turn } });
      codex.push({ method: 'turn/completed', params: { threadId, turn: { ...turn, status: 'completed' } } });
    } else if (['thread/start', 'thread/resume', 'thread/fork'].includes(message.method) && thread) {
      keepSent(thread, params);
      codex.push({ id: message.id, result: { thread: { id: resultThreadId, sessionId: resultThreadId }, ...thread.settings } });
    } else if (message.method === 'thread/read' && thread) {
      codex.push({ id: message.id, result: threadRead(threadId, thread) });
    } else if (message.method === 'thread/settings/update' && thread) {
      // Codex answers once it queued the change, which the thread keeps for its later turns, resumes and forks.
      keepSent(thread, params);
      codex.push({ id: message.id, result: {} });
    } else if (message.method === 'config/read') {
      codex.push({ id: message.id, result: configRead });
    } else {
      codex.push({ id: message.id, result: { userAgent: CODEX_RECORDED_USER_AGENT } });
    }
  });
}

// ------------------------------------------------------------------------------------------------
//                Instance
// ------------------------------------------------------------------------------------------------

export type EffectiveConfigurationFixture = Awaited<ReturnType<typeof codexInstance>>;

export interface CodexInstanceOverrides {
  /** The `config/read` probes and sessions both receive in place of the recorded case's. */
  readonly configRead?: CodexJsonValue;
  /** Probe answers in place of the recorded ones. */
  readonly probeAnswers?: CodexRecordedProcessOptions['answers'];
  readonly displayPolicy?: ProviderDisplayPolicy;
}

/** Readiness and catalog probes answer the recorded case; sessions talk to the native thread fixture. */
export async function codexInstance(
  t: TestContext,
  recordedCase: CodexRecordedCase,
  startSettings: CodexJsonObject = FRESH_THREAD_SETTINGS,
  overrides: CodexInstanceOverrides = {},
) {
  const workingDirectory = await realpath(await mkdtemp(join(tmpdir(), 'codex-effective-')));
  const requests: CodexAppServerRequest[] = [];
  const probes: ScriptedCodexProcess[] = [];
  const threads = new Map<string, NativeThread>();
  const configRead = overrides.configRead ?? CODEX_EFFECTIVE_CONFIGURATION.cases[recordedCase].configRead;
  const probe = () => {
    const process = codexRecordedProcess({ answers: { 'config/read': { result: configRead }, ...overrides.probeAnswers } });
    probes.push(process);
    return process;
  };
  const driver = createCodexProviderDriver({
    displayPolicy: overrides.displayPolicy,
    spawn: (_binaryPath, _args, options) => (options.purpose === 'probe'
      ? probe()
      : sessionProcess(requests, threads, startSettings, configRead)).process,
  });
  const registry = await createAgentProviderRegistry({
    drivers: [driver],
    definitions: [{
      providerKey: parseAgentProviderKey('codex'),
      instanceId: INSTANCE_ID,
      driverConfiguration: { binaryPath: '/usr/local/bin/codex', catalogWorkingDirectory: workingDirectory },
    }],
  });
  t.after(async () => {
    try {
      await registry.dispose();
    } finally {
      await rm(workingDirectory, { recursive: true, force: true });
    }
  });
  const instance = registry.requireInstance(INSTANCE_ID);
  const catalog = await instance.configuration!.listConfiguration();
  return { instance, workingDirectory, requests, probes, catalog };
}

// ------------------------------------------------------------------------------------------------
//                Catalog And Session Helpers
// ------------------------------------------------------------------------------------------------

export function selectField(catalog: AgentConfigurationCatalog, key: string) {
  const found = catalog.fields.find((candidate) => candidate.key === key);
  if (found?.fieldKind !== 'single_select') throw new Error(`Codex catalog has no ${key} field.`);
  return found;
}

export const currentValue = (catalog: AgentConfigurationCatalog, key: string) => selectField(catalog, key).currentValue;
export const optionIds = (catalog: AgentConfigurationCatalog, key: string) => selectField(catalog, key).options.map(({ optionId }) => optionId);
export const defaultLabel = (catalog: AgentConfigurationCatalog, key: string) =>
  selectField(catalog, key).options.find(({ optionId }) => optionId === 'codex-default')?.label;

export async function openSession(fixture: EffectiveConfigurationFixture, configuration: AgentSessionConfiguration, name: string) {
  return fixture.instance.adapter.createSession({
    sessionId: parseAgentSessionId(`codex-effective-${name}`),
    workingDirectory: fixture.workingDirectory,
    configuration,
    onBindingCreated() {},
  });
}

/** A later session on the thread an earlier session used: resumed, or forked through its first turn. */
export async function continueSession(
  fixture: EffectiveConfigurationFixture,
  continuation: 'resume' | 'fork',
  configuration: AgentSessionConfiguration,
  name: string,
) {
  const { resumption, branching } = fixture.instance.adapter;
  const opening = {
    sessionId: parseAgentSessionId(`codex-effective-${name}`), workingDirectory: fixture.workingDirectory, configuration, onBindingCreated() {},
  };
  const binding = { conversationId: parseAgentProviderConversationId(THREAD_ID) };
  if (continuation === 'resume') {
    assert.equal(resumption.kind, 'supported');
    if (resumption.kind === 'supported') return resumption.resumeSession({ ...opening, binding });
  } else {
    assert.equal(branching.kind, 'through_turn');
    if (branching.kind === 'through_turn') return branching.branchSession({ ...opening, source: {
      sessionId: parseAgentSessionId('codex-effective-source'), binding,
      throughTurn: { turnId: parseAgentTurnId('codex-effective-source-turn'), historyAnchor: parseAgentProviderHistoryAnchor('native-turn-1') },
    } });
  }
  throw new Error(`Codex sessions must ${continuation}.`);
}

export async function runTurn(session: AgentProviderSession, name: string) {
  return (await Array.fromAsync(readProviderOutputs(session.startTurn({
    turnId: parseAgentTurnId(`codex-effective-${name}`),
    interactionMode: 'default',
    parts: [{ type: 'text', text: 'Summarize the workspace.' }],
  }).outputs))).flatMap((output) => output.kind === 'event' ? [output.event] : []);
}

export const warnings = (events: readonly AgentEvent[]) =>
  events.flatMap((event) => event.type === 'runtime.warning' ? [[event.payload.code, event.payload.message]] : []);

export async function applySelection(session: AgentProviderSession, key: string, optionId: string) {
  assert.equal(session.configuration.kind, 'selectable');
  if (session.configuration.kind !== 'selectable') return;
  await session.configuration.applyConfigurationSelection({ selection: {
    key, expectedCatalogRevision: 1, expectedFieldRevision: 1, value: { fieldKind: 'single_select', optionId },
  } });
}

export const lastParams = (requests: readonly CodexAppServerRequest[], method: string) =>
  requests.filter((request) => request.method === method).at(-1)?.params ?? {};
export const nativeKeys = (params: CodexJsonObject) => Object.keys(params)
  .filter((key) => ['approvalPolicy', 'approvalsReviewer', 'sandbox', 'permissions', 'model', 'effort'].includes(key)).sort();
