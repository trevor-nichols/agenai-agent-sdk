// ------------------------------------------------------------------------------------------------
//                grokBuildAdapterTestHarness.ts - The real Grok adapter and runtime over a scripted peer
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  parseAgentConfigurationRevisionId, parseAgentInstanceId, parseAgentProviderConversationId,
  parseAgentSessionId, parseAgentTurnId, type AgentSessionConfiguration,
} from '@agen-ai/agent-protocol';
import {
  createAgentProviderRegistry, type AgentProviderRegistry, type AgentProviderInterruptTurnInput,
  type AgentProviderOperationResult, type AgentProviderOutput, type AgentProviderResolveRequestInput,
  type AgentProviderSession, type AgentProviderSessionContext, type AgentProviderStartTurnInput,
  type AgentProviderTurnExecution, type ValidatedMaterializedAgentProviderInstance,
} from '@agen-ai/agent-runtime';
import { createGrokBuildProviderDriver, type GrokBuildProviderOptions } from '@agen-ai/provider-grok-build/node';
import {
  createScriptedGrokBuildProcess, type GrokBuildJson, type GrokBuildPeer,
  type GrokBuildPeerScript, type GrokBuildPeerTurn,
} from '@agen-ai/provider-grok-build/testing';
import type { GrokBuildEffectiveSettings } from '../../src/node/effectiveSettings.js';

function fixtureModelState(settings: GrokBuildEffectiveSettings): GrokBuildJson {
  return {
    currentModelId: settings.currentModel ?? null,
    availableModels: settings.models.map((model) => ({
      modelId: model.model, name: model.label, description: model.description ?? null,
      _meta: {
        totalContextTokens: model.contextWindowTokens ?? null,
        supportsReasoningEffort: model.reasoningEfforts.length > 0,
        reasoningEffort: model.defaultReasoningEffort ?? null,
        reasoningEfforts: model.reasoningEfforts.map((effort) => ({
          value: effort.effort, label: effort.label, description: effort.description ?? null,
        })),
      },
    })),
  };
}

/** The session id Grok 1.0.88 assigned in the recorded initialize-and-session fixture. */
export const GROK_BUILD_TEST_THREAD_ID = "01a1ec22-3a8f-7e92-a7db-38725e98671c";
const INSTANCE_ID = parseAgentInstanceId("grok-primary");
const SESSION_ID = parseAgentSessionId("grok-session-3");

/** A file edit's options with the ids and kinds 1.0.77 and 1.0.88 record; the session-edit label is synthetic. */
export const GROK_BUILD_EDIT_OPTIONS = [
  { optionId: 'allow-edits-session', name: 'Permit edits in this folder until the session ends', kind: 'allow_always' },
  { optionId: 'allow-once', name: 'Yes', kind: 'allow_once' },
  { optionId: 'reject-once', name: 'No, and tell Grok what to do differently', kind: 'reject_once' },
] as const;

export interface GrokBuildAdapterHarnessOptions {
  readonly script?: GrokBuildPeerScript;
  readonly configuration?: AgentSessionConfiguration;
  readonly effectiveSettings?: GrokBuildEffectiveSettings;
  readonly provider?: GrokBuildProviderOptions;
  readonly driverConfiguration?: Record<string, unknown>;
  readonly version?: string;
  readonly inheritEnvironment?: boolean;
  readonly temporaryDirectory?: string;
}

export interface GrokBuildAdapterHarness {
  readonly instance: Promise<ValidatedMaterializedAgentProviderInstance>;
  readonly registry: Promise<AgentProviderRegistry>;
  readonly binaryPath: string;
  readonly peer: GrokBuildPeer;
  readonly openSession: () => Promise<AgentProviderSession>;
  readonly createSession: () => Promise<AgentProviderSession>;
  readonly startTurn: (input: AgentProviderStartTurnInput) => Promise<AgentProviderTurnExecution>;
  readonly interruptTurn: (input: AgentProviderInterruptTurnInput) => Promise<AgentProviderOperationResult>;
  readonly workspaceRoot: string;
  readonly promptCalls: number[];
  readonly stopped: number[];
  readonly permissionDecisions: string[];
  readonly disposeRetainedTurns: () => Promise<void>;
  readonly cleanup: () => Promise<void>;
}

/** Every field starts at the harness default. */
export function grokBuildSessionContext(
  configuration: AgentSessionConfiguration = {
    kind: 'selected', revision: parseAgentConfigurationRevisionId("grok-configuration-1"), catalogRevision: 1, selections: [],
  },
  workingDirectory = "/workspace",
): Omit<AgentProviderSessionContext, 'interactions'> {
  return { sessionId: SESSION_ID, workingDirectory, configuration };
}

export function grokBuildTurnCommand(): AgentProviderStartTurnInput {
  return {
    turnId: parseAgentTurnId("4"),
    interactionMode: "default",
    summary: "Update the workspace",
    parts: [{ type: "text", text: "Update the workspace" }],
  };
}

/** A recorded-shape edit turn: initial updates, one native edit prompt, the edit, then terminal updates. */
function permissionTurn(input: {
  readonly workspaceRoot: string;
  readonly initialUpdates: readonly unknown[];
  readonly terminalUpdates: readonly unknown[];
  readonly permissionDecisions: string[];
}) {
  return async (turn: GrokBuildPeerTurn) => {
    const sessionId = GROK_BUILD_TEST_THREAD_ID;
    const tool = { 'x.ai/tool': { version: 1, name: 'search_replace', kind: 'edit', namespace: 'grok_build', label: 'Edit', read_only: false } };
    const path = join(input.workspaceRoot, 'approved.txt');
    for (const update of input.initialUpdates) turn.notify('session/update', { sessionId, update: update as never });
    turn.notify('session/update', { sessionId, update: { sessionUpdate: 'tool_call', toolCallId: 'call-edit-1', title: 'search_replace', rawInput: { file_path: path, old_string: '', new_string: 'approved' }, _meta: tool } });
    const answer = await turn.request('session/request_permission', {
      sessionId,
      toolCall: { toolCallId: 'call-edit-1', kind: 'edit', title: 'Edit `approved.txt`', rawInput: { file_path: path }, _meta: { ...tool, 'x.ai/requestingSessionId': sessionId } },
      options: GROK_BUILD_EDIT_OPTIONS.map((option) => ({ ...option })),
    });
    const outcome = (answer.result as { outcome: { outcome: string; optionId?: string } }).outcome;
    input.permissionDecisions.push(outcome.optionId ?? outcome.outcome);
    if (outcome.optionId?.startsWith('allow')) writeFileSync(path, 'approved\n');
    turn.notify('session/update', { sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: 'call-edit-1', status: outcome.optionId?.startsWith('allow') ? 'completed' : 'failed', content: [{ type: 'diff', path, oldText: '', newText: 'approved' }] } });
    turn.notify('session/update', { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Workspace updated.' } } });
    for (const update of input.terminalUpdates as readonly Record<string, unknown>[]) {
      // A turn's own `turn_completed` names its prompt, as Grok's always does.
      const own = update.sessionUpdate === 'turn_completed' && !('prompt_id' in update) ? { ...update, prompt_id: turn.promptId } : update;
      turn.notify('_x.ai/session_notification', { sessionId, update: own as never });
    }
    turn.notify('_x.ai/session/prompt_complete', { sessionId, promptId: turn.promptId, stopReason: 'end_turn', agentResult: null });
    return { stopReason: 'end_turn', _meta: { sessionId, promptId: turn.promptId, requestId: turn.promptId } };
  };
}

export function createGrokBuildAdapterHarness(
  mode: 'permission' | 'scripted' = 'permission',
  initialUpdates: readonly unknown[] = [],
  terminalUpdates: readonly unknown[] = [],
  options: GrokBuildAdapterHarnessOptions = {},
): GrokBuildAdapterHarness {
  const root = mkdtempSync(join(options.temporaryDirectory ?? tmpdir(), "agenai-grok-adapter-"));
  const workspaceRoot = join(realpathSync(root), "workspace");
  mkdirSync(workspaceRoot);
  writeFileSync(join(workspaceRoot, "existing.txt"), "before\n");
  const promptCalls: number[] = [];
  const permissionDecisions: string[] = [];
  const onPrompt = mode === 'permission'
    ? permissionTurn({ workspaceRoot, initialUpdates, terminalUpdates, permissionDecisions })
    : options.script?.onPrompt;
  const effectiveSettings = options.effectiveSettings;
  const source = options.script;
  const peer = createScriptedGrokBuildProcess({
    ...source,
    ...(effectiveSettings === undefined || source?.initialize !== undefined ? {} : { initialize: (recorded: Record<string, GrokBuildJson>) => ({
      ...recorded,
      _meta: { ...recorded._meta as Record<string, GrokBuildJson>, modelState: fixtureModelState(effectiveSettings) },
    }) }),
    async onPrompt(turn) {
      promptCalls.push(promptCalls.length + 1);
      return onPrompt ? onPrompt(turn) : { stopReason: 'end_turn', _meta: { promptId: turn.promptId } };
    },
  });
  const binaryPath = join(root, 'grok');
  const modes = effectiveSettings?.permissionModes ?? ['default', 'auto', 'bypassPermissions'];
  writeFileSync(binaryPath, [
    '#!/bin/sh',
    'case "$1" in',
    `--version) printf '%s\\n' 'grok ${options.version ?? '1.0.88'} (2fe3608f7398) [stable]' ;;`,
    `--help) printf '%s\\n' '--permission-mode <MODE> [possible values: ${modes.join(', ')}]' ;;`,
    "models) printf '%s\\n' 'You are logged in.' ;;",
    '*) exit 64 ;;',
    'esac\n',
  ].join('\n'), { mode: 0o700 });
  const driver = createGrokBuildProviderDriver({
    binaryPath,
    catalogWorkingDirectory: workspaceRoot,
    ...(options.inheritEnvironment ? {} : { env: { PATH: '/usr/bin:/bin', HOME: root } }),
    limits: { cancelGraceMs: 50 },
    processFactory: peer.processFactory,
    ...options.provider,
  });
  const registry = createAgentProviderRegistry({
    drivers: [driver],
    definitions: [{
      providerKey: driver.providerKey, instanceId: INSTANCE_ID,
      driverConfiguration: options.driverConfiguration ?? {},
    }],
  });
  const instance = registry.then((value) => value.requireInstance(INSTANCE_ID));
  const prepare = async () => {
    const installed = await instance;
    if (effectiveSettings !== undefined) {
      await installed.configuration?.listConfiguration();
      // The dedicated discovery tests assert its frames. This harness exposes session wire traffic.
      peer.launches.length = 0;
      peer.received.length = 0;
      peer.terminations.length = 0;
    }
    return installed.adapter;
  };
  let sessionPromise: Promise<AgentProviderSession> | null = null;
  const context = grokBuildSessionContext(options.configuration, workspaceRoot);
  const openSession = () => {
    sessionPromise ??= prepare().then((adapter) => {
      if (adapter.resumption.kind !== 'supported') throw new Error('Grok Build must support resumption.');
      return adapter.resumption.resumeSession({
        ...context, binding: { conversationId: parseAgentProviderConversationId(GROK_BUILD_TEST_THREAD_ID) },
      });
    });
    return sessionPromise;
  };
  const createSession = () => {
    sessionPromise ??= prepare().then((adapter) => adapter.createSession({
      ...context, onBindingCreated: () => undefined,
    }));
    return sessionPromise;
  };
  return {
    instance,
    registry,
    binaryPath,
    peer,
    openSession,
    createSession,
    async startTurn(input) { return (await openSession()).startTurn(input); },
    async interruptTurn(input) {
      const interruption = (await openSession()).interruption;
      if (interruption.kind !== "supported") throw new Error("Grok Build interruption must be supported.");
      return interruption.interruptTurn(input);
    },
    workspaceRoot,
    promptCalls,
    stopped: peer.terminations,
    permissionDecisions,
    disposeRetainedTurns: async () => { await (await openSession()).close({ reason: "other" }); },
    cleanup: async () => {
      try {
        const session = await sessionPromise?.catch(() => undefined);
        await session?.close({ reason: 'other' });
        const created = await registry.catch(() => undefined);
        await created?.dispose();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  };
}

export function grokBuildRuntimeEvents(events: readonly AgentProviderOutput[]) {
  return events.filter((event) => event.kind === "event");
}

/** Answers the first open request with Grok's allow-once (or reject-once) option, or cancels it. */
export function grokBuildContinuationFrom(
  events: readonly AgentProviderOutput[],
  input: Readonly<{ decision?: 'approved' | 'denied' | 'canceled' }> = {},
): AgentProviderResolveRequestInput {
  const opened = grokBuildRuntimeEvents(events).find((entry) => entry.event.type === "request.opened");
  assert.ok(opened && opened.event.type === "request.opened" && opened.event.payload.request.requestKind === 'approval');
  const request = opened.event.payload.request;
  const decision = input.decision ?? 'approved';
  if (decision === 'canceled') {
    return { resolution: { requestKind: "approval", requestId: request.requestId, disposition: 'canceled' } };
  }
  const option = request.options.find((candidate) => candidate.decision === decision && candidate.consequence.kind === 'scoped');
  assert.ok(option, `Grok offered no once-only ${decision} option.`);
  return { resolution: { requestKind: "approval", requestId: request.requestId, disposition: 'selected', optionId: option.optionId } };
}

export async function waitForGrokBuildPrompt(harness: GrokBuildAdapterHarness): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (harness.promptCalls.length > 0) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
  assert.fail("Grok Build prompt did not start.");
}
