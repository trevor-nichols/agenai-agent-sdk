import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';

import { parseAgentInstanceId, parseAgentTurnId, type AgentTurnInteractionMode } from '@agen-ai/agent-protocol';
import { createAgentProviderRegistry, type AgentProviderSession } from '@agen-ai/agent-runtime';

import { CODEX_PROVIDER_KEY } from '../../src/index.js';
import { createCodexProviderDriver, type CodexProviderOptions } from '../../src/node/index.js';
import { codexRecord, isCodexAppServerRequest, type CodexAppServerOutboundMessage, type CodexJsonObject } from '../../src/node/protocol.js';
import { createScriptedCodexProcess, createCodexScriptResponder, type ScriptedCodexProcess } from '../../src/testing/index.js';
import { CODEX_FILE_CHANGE_TURN as recording } from '../../src/testing/fixtures/fileChangeTurn.js';
import { codexSessionInput } from './codexHarness.js';
import { readCodexRelease } from './codexReleases.js';
import { DEFAULT_PRESET, PLAN_PRESET } from './turnPlanCodex.js';

type Incoming = CodexAppServerOutboundMessage;
type Hook = (message: Incoming, peer: ScriptedCodexProcess, purpose: string, answer: () => void) => boolean | Promise<void>;

export const ENTRY_POINTS = ['raw', 'registry'] as const;
export const PUBLIC_WAIT_MS = 600;
export const threadId = recording.threadId;
const started = recording.beforeApproval[0];
const turn = started.params.turn;

export function acknowledgeTurn(message: Incoming, peer: ScriptedCodexProcess, approval = false): void {
  assert.ok(isCodexAppServerRequest(message));
  peer.push({ id: message.id, result: { turn: { ...turn, items: [] } } });
  peer.push(started as unknown as Parameters<typeof peer.push>[0]);
  if (!approval) return;
  for (const frame of [...recording.beforeApproval.slice(1), recording.approval]) {
    peer.push(frame as unknown as Parameters<typeof peer.push>[0]);
  }
}

export function completeTurn(peer: ScriptedCodexProcess, status = 'completed'): void {
  peer.push({ method: 'turn/completed', params: { threadId, turn: { ...turn, items: [], status } } });
}

export function startTurn(session: AgentProviderSession, signal?: AbortSignal, interactionMode: AgentTurnInteractionMode = 'default') {
  return session.startTurn({
    turnId: parseAgentTurnId('review-turn'), parts: [{ type: 'text', text: 'Continue.' }], interactionMode,
    ...(signal === undefined ? {} : { signal }),
  });
}

export function settle<T>(work: T | PromiseLike<T>): Promise<{ value: Awaited<T>; error?: never } | { error: unknown; value?: never }> {
  return Promise.resolve(work).then((value) => ({ value }), (error: unknown) => ({ error }));
}

export const methodOf = (message: Incoming): string | undefined => 'method' in message ? message.method : undefined;
export const paramsOf = (message: Incoming): CodexJsonObject => 'params' in message ? codexRecord(message.params) : {};

export async function lifecyclePeer(
  t: TestContext,
  api: (typeof ENTRY_POINTS)[number],
  release: string,
  config: Pick<CodexProviderOptions, 'sessionHome' | 'stderr' | 'managedContent' | 'extraSecretValues'> & { signedOut?: boolean; requestTimeoutMs?: number } = {},
) {
  const workingDirectory = await realpath(await mkdtemp(join(tmpdir(), 'codex-public-lifecycle-')));
  const recordedMethods = readCodexRelease<{ client_request: string[] }>(release, 'advertised.json').client_request;
  const surface = readCodexRelease<{ surface: Record<string, string[]> }>(release, 'surface.json').surface;
  for (const frame of [...recording.beforeApproval, recording.approval]) {
    assert.ok(surface['id' in frame ? 'server_request' : 'server_notification']?.includes(frame.method), frame.method);
  }
  const diagnostics: { operation?: string; reasonCode: string }[] = [];
  const wire: { purpose: string; message: Incoming }[] = [];
  const launches: string[] = [];
  const state: { hook?: Hook; approval: string } = { approval: 'on-request' };
  const driver = createCodexProviderDriver({
    ...(config.sessionHome === undefined ? {} : { sessionHome: config.sessionHome }),
    ...(config.managedContent === undefined ? {} : { managedContent: config.managedContent }),
    ...(config.stderr === undefined ? {} : { stderr: config.stderr }),
    ...(config.extraSecretValues === undefined ? {} : { extraSecretValues: config.extraSecretValues }),
    environmentAuthority: () => 'fixed',
    onDiagnostic: ({ operation, reasonCode }) => diagnostics.push({ operation, reasonCode }),
    limits: { requestTimeoutMs: config.requestTimeoutMs ?? 1800, terminationGracePeriodMs: 75, terminationKillWaitMs: 75, cancelGraceMs: 1200 },
    spawn(_command, _args, { purpose }) {
      launches.push(purpose);
      const respond = createCodexScriptResponder({ account: config.signedOut ? 'none' : 'chatgpt', userAgent: `codex_cli_rs/${release}` });
      return createScriptedCodexProcess([], (message, peer) => {
        if (isCodexAppServerRequest(message)) assert.ok(recordedMethods.includes(message.method), message.method);
        wire.push({ purpose, message });
        const answer = () => {
          if (isCodexAppServerRequest(message)) {
            switch (message.method) {
              case 'collaborationMode/list':
                peer.push({ id: message.id, result: { data: [DEFAULT_PRESET, PLAN_PRESET] } });
                return;
              case 'thread/start':
              case 'thread/resume':
                peer.push({ id: message.id, result: { thread: { id: threadId }, approvalPolicy: state.approval,
                  sandbox: { type: 'readOnly' }, model: 'gpt-6.1-sol', reasoningEffort: 'medium' } });
                return;
              case 'turn/interrupt':
                peer.push({ id: message.id, result: {} });
                completeTurn(peer);
                return;
            }
          }
          for (const reply of respond(message)) peer.push(reply);
        };
        const handled = state.hook?.(message, peer, purpose, answer);
        if (handled) return handled === true ? undefined : handled;
        answer();
      }).process;
    },
  });
  const definition = {
    providerKey: CODEX_PROVIDER_KEY, instanceId: parseAgentInstanceId('public-lifecycle'),
    driverConfiguration: { binaryPath: '/scripted/codex', catalogWorkingDirectory: workingDirectory, homePath: workingDirectory },
  } as const;
  const registry = api === 'registry' ? await createAgentProviderRegistry({ drivers: [driver], definitions: [definition] }) : undefined;
  const instance = registry ? registry.requireInstance(definition.instanceId) : await driver.materialize(definition);
  const dispose = () => registry ? registry.dispose() : instance.dispose();
  t.after(async () => {
    try { await dispose(); }
    finally { await rm(workingDirectory, { recursive: true, force: true }); }
  });
  const open = (overrides?: Parameters<typeof codexSessionInput>[1]) => {
    const { sessionId, configuration, onBindingCreated, signal } = codexSessionInput({ workingDirectory }, overrides);
    return instance.adapter.createSession({
      sessionId, configuration, workingDirectory, onBindingCreated, ...(signal === undefined ? {} : { signal }),
    });
  };
  const writes = (method: string) => wire.filter(({ message }) => methodOf(message) === method);
  const reports = (method: string) => diagnostics.filter(({ operation, reasonCode }) =>
    operation === method && /after_wait|unanswered_at_exit|reply_delivery_unconfirmed/u.test(reasonCode)).map(({ reasonCode }) => reasonCode);
  return { api, instance, open, dispose, state, wire, writes, diagnostics, reports, workingDirectory, launches };
}
