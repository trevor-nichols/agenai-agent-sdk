// ------------------------------------------------------------------------------------------------
//                installed.ts - Installed Cursor SDK platform with an offline executor
// ------------------------------------------------------------------------------------------------

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import './isolatedHome.mjs';
import type { TestContext } from 'node:test';
import { ConfigurationError, createAgentPlatform, JsonlLocalAgentStore,
  type InteractionUpdate, type ModelSelection, type SDKConnectionState, type SDKModel } from '@cursor/sdk';
import type { CursorProviderOptions, CursorSdkModule } from '../../src/node/index.js';
import { open, sessionInput } from '../support.js';
import { installedCursorRelease } from './releaseRecords.js';

// Read once at load, so no test's host-read window sees the SDK's manifest, wherever the package
// store links it from.
const release = installedCursorRelease();

export const auto = { id: 'auto', displayName: 'Auto' };
export const tern = { id: 'tern-2', displayName: 'Tern 2' };
type SendUpdate = (update: InteractionUpdate) => Promise<void>;
type Script = (send: SendUpdate, connection: (state: SDKConnectionState) => void) => Promise<void>;

export async function local(t: TestContext, script: Script, models: SDKModel[] = [auto, tern], controls?: {
  steer?: import('@cursor/sdk').Run['steer'];
  checkpoint?: boolean;
  summarize?: Script;
  connectionStates?: readonly SDKConnectionState[];
  limits?: CursorProviderOptions['limits'];
  onDiagnostic?: CursorProviderOptions['onDiagnostic'];
}) {
  const workspace = await mkdtemp(join(tmpdir(), 'cursor-installed-'));
  const store = new JsonlLocalAgentStore(join(workspace, '.sdk'));
  const platform = await createAgentPlatform({ localStore: store, stateRoot: join(workspace, 'state'), workspaceRef: workspace });
  const sent: { input: unknown; model?: ModelSelection }[] = [];
  const reviews: (boolean | undefined)[] = [];
  const creations: ModelSelection[] = [];
  const resumes: string[] = [];
  platform.resolveLocalModelSelection = async (selection) => {
    if (!models.some(({ id }) => id === selection.id)) throw new ConfigurationError('Unknown offline model');
    return selection;
  };
  platform.acquireLocalExecutor = async ({ autoReview }) => {
    reviews.push(autoReview);
    return {
      cacheMiss: false,
      async release() {},
      handle: {
        async run(input: unknown, options: { model?: ModelSelection; initialState?: unknown; onCheckpoint?: (value: unknown) => void | Promise<void>;
          onConnectionStateChange?: (state: SDKConnectionState) => void }, listener: { sendUpdate: SendUpdate }) {
          sent.push({ input, ...(options.model ? { model: options.model } : {}) });
          const summarize = input && typeof input === 'object' && Reflect.get(input, 'summarize') === true;
          const execute = summarize && controls?.summarize ? controls.summarize : script;
          return {
            abort() {},
            ...(controls?.steer ? { steer: controls.steer } : {}),
            done: (async () => {
              for (const state of controls?.connectionStates ?? []) options.onConnectionStateChange?.(state);
              if (!summarize && controls?.checkpoint) await options.onCheckpoint?.(options.initialState);
              await execute(listener.sendUpdate, (state) => options.onConnectionStateChange?.(state));
            })(),
          };
        },
      },
    };
  };
  // The double reports the installed release, so its source rule is the release's own.
  const sdk = async (): Promise<CursorSdkModule> => ({
    version: release,
    Agent: {
      create(options) {
        if (options.model) creations.push(options.model);
        return platform.createAgent(options);
      },
      resume(id, options) {
        resumes.push(id);
        return platform.resumeAgent(id, options ?? {});
      },
      listRuns: (id, options) => platform.listRuns(id, options),
      archive: (id) => platform.archiveAgent(id),
      unarchive: (id) => platform.unarchiveAgent(id),
      delete: (id) => platform.deleteAgent(id),
    },
    Cursor: { models: { async list() { return models; } } },
  });
  const { registry, instance } = await open({ sdk, ...(controls?.limits ? { limits: controls.limits } : {}),
    ...(controls?.onDiagnostic ? { onDiagnostic: controls.onDiagnostic } : {}) });
  t.after(async () => {
    try { await registry.dispose(); }
    finally { await rm(workspace, { recursive: true, force: true }); }
  });
  return { registry, instance, platform, sdk, sent, reviews, creations, resumes, input: { ...sessionInput, workingDirectory: workspace } };
}
