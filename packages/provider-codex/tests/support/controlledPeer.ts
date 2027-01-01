// ------------------------------------------------------------------------------------------------
//                controlledPeer.ts - Synthetic controls peer and consent host - Dependencies: verificationPeer
// ------------------------------------------------------------------------------------------------

import { guardedHome } from './requireHomeGuard.js';
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';

import { parseAgentInstanceId, parseAgentSessionId, type AgentSessionId } from '@agen-ai/agent-protocol';
import type { ControlApproval } from '@agen-ai/provider-kit';

import { CODEX_PROVIDER_KEY, type CodexControlField, type CodexControlSelection } from '../../src/index.js';
import { createCodexControlledProvider, type CodexControlledProviderOptions } from '../../src/node/index.js';
import type { CodexJsonObject } from '../../src/node/protocol.js';
import { CODEX_TEST_BINARY } from './codexHarness.js';
import { DEFAULT_PRESET, PLAN_PRESET } from './turnPlanCodex.js';
import { createVerificationPeer, verificationAccount } from './verificationPeer.js';
import { submit } from './verifiedSession.js';

// Synthetic app-server replies, independent of the choices passed to prepare. No release claim.
export const pair = { model: 'gpt-5.6-luna', reasoningEffort: 'low' };
export const model = {
  id: 'picker-luna', model: pair.model, displayName: 'Luna', description: 'Synthetic model',
  hidden: false, isDefault: true, defaultReasoningEffort: 'medium',
  supportedReasoningEfforts: ['low', 'medium', 'future'].map((reasoningEffort) => ({ reasoningEffort, description: 'An effort' })),
  serviceTiers: [{ id: 'priority', name: 'Fast', description: 'Faster responses' }],
  defaultServiceTier: 'priority', multiAgentVersion: 'v2',
};
export const secondModel = {
  ...model, id: 'picker-sol', model: 'gpt-6.1-sol', displayName: 'Sol', isDefault: false,
  supportedReasoningEfforts: [{ reasoningEffort: 'medium', description: 'Balanced' }],
};
export const absent = () => ({ error: { code: -32601, message: 'Unsupported method' } });
const sandbox = { type: 'readOnly', networkAccess: false };
const opening = {
  model: pair.model, reasoningEffort: 'medium', approvalPolicy: 'on-request', approvalsReviewer: 'user',
  sandbox, activePermissionProfile: { id: ':read-only' }, serviceTier: 'priority',
};

export function settings(threadId: string, values: CodexJsonObject = {}) {
  return { method: 'thread/settings/updated', params: { threadId, threadSettings: {
    modelProvider: 'openai', model: pair.model, effort: pair.reasoningEffort,
    approvalPolicy: 'on-request', approvalsReviewer: 'user', sandboxPolicy: sandbox, serviceTier: 'priority', ...values,
  } } };
}

const keyFlags = { openai_base_url: 'https://api.openai.com/v1', cli_auth_credentials_store: 'ephemeral' };
export function configuration({ key = false, revision = 'a', values = {} }: {
  key?: boolean; revision?: string; values?: CodexJsonObject;
} = {}) {
  const user = { model_provider: 'openai', sandbox_mode: 'read-only', ...values };
  const origin = {
    name: { type: 'user', file: '/private-fixture/config.toml', profile: null },
    version: 'sha256:' + revision.repeat(64),
  };
  const flags = { name: { type: 'sessionFlags' }, version: 'sha256:' + 'f'.repeat(64) };
  return { result: {
    config: {
      model_providers: {}, chatgpt_base_url: 'https://chatgpt.com/backend-api/', openai_base_url: null,
      approval_policy: null, approvals_reviewer: null, model: null, model_reasoning_effort: null,
      ...user, ...(key && keyFlags),
    },
    layers: [...(key ? [{ ...flags, config: keyFlags }] : []), { ...origin, config: user }],
    origins: Object.fromEntries([
      ...Object.keys(user).map((name) => [name, origin]),
      ...(key ? Object.keys(keyFlags).map((name) => [name, flags]) : []),
    ]),
  } };
}

type Schedule = NonNullable<Parameters<typeof createVerificationPeer>[0]>;
type Fixture = Schedule & Pick<CodexControlledProviderOptions, 'limits' | 'displayPolicy'> & { key?: boolean };
export async function controls(t: TestContext, { key = false, reads, limits, displayPolicy, ...schedule }: Fixture = {}) {
  const workingDirectory = await realpath(await mkdtemp(join(tmpdir(), 'controlled-codex-')));
  const instanceId = parseAgentInstanceId('controlled-codex');
  const approvals = new Map<AgentSessionId, ControlApproval<'codex'>>();
  const host: { authority: string; readApproval: CodexControlledProviderOptions['readApproval'] } = {
    authority: 'private-revision', readApproval: ({ sessionId }) => approvals.get(sessionId) ?? null,
  };
  const provider = {
    id: 'openai', name: 'OpenAI', canEdit: false, baseUrl: key ? keyFlags.openai_base_url : null, settings: { type: 'openai' },
  };
  const peer = createVerificationPeer({
    turn: ({ threadId }) => ({ afterReceipt: [settings(threadId)] }),
    ...schedule, opening: { ...opening, runtimeWorkspaceRoots: [workingDirectory], ...schedule.opening },
    reads: {
      initialize: ({ codexHome }) => ({ result: { codexHome: codexHome!, userAgent: 'codex_cli_rs/1.234.5 (test; x86_64) synthetic' } }),
      'account/read': () => key ? undefined : { result: verificationAccount('user-one', 'workspace-one') },
      'modelProvider/list': () => ({ result: { defaultProviderId: 'openai', canChangeDefault: false, data: [provider] } }),
      'config/read': () => configuration({ key }),
      'model/list': ({ params }) => params.cursor == null
        ? { result: { data: [model], nextCursor: 'page-two' } }
        : params.cursor === 'page-two' ? { result: { data: [secondModel], nextCursor: null } } : absent(),
      'collaborationMode/list': () => ({ result: { data: [DEFAULT_PRESET, PLAN_PRESET] } }),
      'modelProvider/capabilities/read': () => ({ result: { webSearch: true, imageGeneration: true } }),
      'experimentalFeature/list': () => ({ result: {
        data: ['shell_tool', 'view_image', 'image_generation', 'fast_mode'].map((name) =>
          ({ name, stage: 'stable', enabled: true, defaultEnabled: true })),
        nextCursor: null,
      } }),
      ...reads,
    },
  });
  const launches: { purpose: string; cwd: string; args: readonly string[] }[] = [];
  const controller = createCodexControlledProvider({
    version: 1, binaryPath: CODEX_TEST_BINARY, homePath: guardedHome()!, env: {}, limits, displayPolicy,
    spawn(file, args, options) {
      launches.push({ purpose: options.purpose, cwd: options.cwd, args: [...args] });
      return peer.spawn(file, args, options);
    },
    ...(key && { credentials: { apiKey: 'sk-synthetic-controls' } }),
    readAuthority: () => host.authority,
    readApproval: (scope) => host.readApproval(scope),
  });
  const remove = () => rm(workingDirectory, { recursive: true, force: true });
  const materialize = async () => controller.driver.materialize({
    providerKey: CODEX_PROVIDER_KEY, instanceId, driverConfiguration: { catalogWorkingDirectory: workingDirectory },
  });
  const instance = await materialize().catch(async (error: unknown) => { await remove(); throw error; });
  t.after(async () => {
    try {
      await instance.dispose();
      peer.assertClosed();
    } finally {
      await remove();
    }
  });
  const { adapter } = instance;
  const discover = (signal?: AbortSignal) => controller.discover({ instanceId, workingDirectory, signal });
  async function available() {
    const result = await discover();
    assert.equal(result.kind, 'available', JSON.stringify(result.kind === 'unavailable' ? result.reason : null));
    return result;
  }
  async function choose(selection: CodexControlSelection = pair, requireBeforeInput?: readonly CodexControlField[], id = 'approved') {
    return { discovery: await available(), sessionId: parseAgentSessionId(id), selection, requireBeforeInput, expiresAtMs: Date.now() + 60_000 };
  }
  async function approve(...args: Parameters<typeof choose>) {
    const input = await choose(...args);
    const result = controller.prepare(input);
    assert.equal(result.kind, 'ready', JSON.stringify(result.kind === 'rejected' ? result.reason : null));
    const { launch } = result;
    approvals.set(input.sessionId, launch.approval);
    return {
      launch,
      input: { sessionId: input.sessionId, workingDirectory, configuration: launch.sessionConfiguration, onBindingCreated() {} },
    };
  }
  async function execute(...args: Parameters<typeof choose>) {
    const { input, launch } = await approve(...args);
    const session = await adapter.createSession(input);
    const outputs = await submit(session, { interactionMode: launch.interactionMode });
    await session.close({ reason: 'other' });
    await instance.dispose();
    return { outputs, launch, receipt: launch.receipt() };
  }
  return { adapter, instance, host, peer, launches, workingDirectory, controller, approvals, discover, available, choose, approve, execute };
}
