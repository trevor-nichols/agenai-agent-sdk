// ------------------------------------------------------------------------------------------------
//                selectionPlatform.ts - Observe the installed SDK's original local run offline
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import type { AgentProviderRegistry, MaterializedAgentProviderInstance } from '@agen-ai/agent-runtime';
import './isolatedHome.mjs';
import { createAgentPlatform, JsonlLocalAgentStore, RateLimitError,
  type InteractionUpdate, type LocalAgentOptions, type ModelSelection, type Run, type RunResult, type SDKModel } from '@cursor/sdk';
import type { CursorSdkModule } from '../../src/node/index.js';
import { fakeKey, open, sessionInput } from '../support.js';
import { opening } from './parameterMenus.js';
import { installedCursorRelease } from './releaseRecords.js';

const models: SDKModel[] = [
  { id: 'tern-router', displayName: 'Router', aliases: ['auto'] },
  { id: 'tern-2', displayName: 'Tern 2',
    parameters: [
      { id: 'fast', displayName: 'Fast', values: [{ value: 'false' }, { value: 'true' }] },
      { id: 'context', displayName: 'Context', values: [{ value: 'standard' }, { value: 'extended' }] },
    ],
    variants: [
      { displayName: 'Standard', isDefault: true, params: [{ id: 'context', value: 'standard' }, { id: 'fast', value: 'false' }] },
      { displayName: 'Fast', params: [{ id: 'context', value: 'standard' }, { id: 'fast', value: 'true' }] },
      { displayName: 'Extended', isMaxMode: true, params: [{ id: 'context', value: 'extended' }, { id: 'fast', value: 'false' }] },
    ] },
];

function snapshot(model: ModelSelection | undefined) {
  const copy = structuredClone(model);
  if (copy?.params) {
    for (const parameter of copy.params) Object.freeze(parameter);
    Object.freeze(copy.params);
  }
  return Object.freeze(copy);
}

type Phase = 'create' | 'send';
type McpAuthRequestHandler = NonNullable<LocalAgentOptions['onMcpAuthRequest']>;
export type McpAuthDecision = NonNullable<Awaited<ReturnType<McpAuthRequestHandler>>>;

/** Keep the installed Local platform and native model resolver on both ordinary and controlled paths. */
export async function selectionPeer(t: TestContext, limited: readonly Phase[] = []) {
  const workspace = await realpath(await mkdtemp(join(tmpdir(), 'cursor-selection-')));
  const resources: { owner?: AgentProviderRegistry | MaterializedAgentProviderInstance } = {};
  t.after(async () => {
    try {
      if (resources.owner) assert.equal(await resources.owner.dispose(), undefined);
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });
  const store = new JsonlLocalAgentStore(join(workspace, '.sdk'));
  const platform = await createAgentPlatform({ localStore: store, stateRoot: join(workspace, 'state'), workspaceRef: workspace });
  const calls = { providerCatalog: 0, create: 0, send: 0, acquire: 0, execute: 0, stream: 0, wait: 0 };
  const lookups: Phase[] = [];
  const catalog = structuredClone(models);
  const evidence: {
    mcpAnswer?: McpAuthDecision | undefined;
    requested?: Readonly<ModelSelection> | undefined;
    executor?: Readonly<ModelSelection> | undefined;
    handle?: Pick<Run, 'agentId' | 'id' | 'requestId' | 'model'>;
    result?: Pick<RunResult, 'id' | 'requestId' | 'model' | 'status'>;
    sharedModel?: boolean;
  } = {};

  // Replace the SDK's private catalog I/O, leaving resolveLocalModelSelection and its
  // send-time recovery intact. Refuse a renamed seam before the first native call.
  const lookup = 'listModelsForLocalValidation';
  assert.equal(typeof Reflect.get(platform, lookup), 'function');
  Object.defineProperty(platform, lookup, { value: async (key: string) => {
    assert.ok(key === fakeKey, 'expected the explicit synthetic API key');
    const phase = calls.send ? 'send' : 'create';
    lookups.push(phase);
    if (limited.includes(phase)) throw new RateLimitError('Offline model catalog rate limit');
    return structuredClone(catalog);
  } });
  platform.acquireLocalExecutor = async () => {
    calls.acquire++;
    return {
      cacheMiss: false,
      async release() {},
      handle: {
        async run(_input: unknown, options: { model?: ModelSelection; onMcpAuthRequest?: McpAuthRequestHandler },
          listener: { sendUpdate(update: InteractionUpdate): Promise<void> }) {
          calls.execute++;
          evidence.executor = snapshot(options.model);
          if (options.onMcpAuthRequest) {
            evidence.mcpAnswer = await options.onMcpAuthRequest({ serverName: 'local-fixture', toolCallId: 'auth-1' });
          }
          return { abort() {}, done: listener.sendUpdate({ type: 'text-delta', text: 'Offline execution.' }) };
        },
      },
    };
  };

  const sdk: CursorSdkModule = {
    version: installedCursorRelease(),
    Cursor: { models: { async list() { calls.providerCatalog++; return structuredClone(catalog); } } },
    Agent: {
      listRuns: (id, options) => platform.listRuns(id, options),
      async create(options) {
        calls.create++;
        evidence.requested = snapshot(options.model);
        const agent = await platform.createAgent(options);
        const send = agent.send.bind(agent);
        agent.send = async (message, overrides) => {
          calls.send++;
          assert.equal(overrides?.model, undefined);
          const run = await send(message, overrides);
          const { agentId, id, requestId, model } = run;
          evidence.handle = structuredClone({ agentId, id, requestId, model });
          const stream = run.stream.bind(run);
          const wait = run.wait.bind(run);
          run.stream = () => { calls.stream++; return stream(); };
          run.wait = async () => {
            calls.wait++;
            const result = await wait();
            evidence.sharedModel = model === result.model;
            evidence.result = structuredClone({ id: result.id, requestId: result.requestId, status: result.status, model: result.model });
            return result;
          };
          return run;
        };
        return agent;
      },
    },
  };
  return { sdk, workspace, store, catalog, resources, calls, lookups, evidence };
}

export async function selectionPlatform(t: TestContext, choices: Record<string, string>, limited: readonly Phase[] = []) {
  const { sdk, workspace, resources, calls, lookups, evidence } = await selectionPeer(t, limited);
  const { instance, registry } = await open({ sdk: async () => sdk, settingSources: [] });
  resources.owner = registry;
  const catalog = await instance.configuration!.listConfiguration();
  return {
    calls, lookups, evidence,
    create: () => instance.adapter.createSession({ ...sessionInput, workingDirectory: workspace, configuration: opening(catalog, choices) }),
  };
}
