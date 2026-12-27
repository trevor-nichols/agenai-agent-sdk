// ------------------------------------------------------------------------------------------------
//                verifiedInstance.ts - A materialized verified driver with a scripted native account
// ------------------------------------------------------------------------------------------------

import { guardedHome } from './requireHomeGuard.js';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';

import { parseAgentInstanceId } from '@agen-ai/agent-protocol';
import type { MaterializedAgentProviderInstance } from '@agen-ai/agent-runtime';

import { CODEX_PROVIDER_KEY } from '../../src/index.js';
import { createVerifiedCodexProvider } from '../../src/node/index.js';
import { CODEX_EFFECTIVE_CONFIGURATION } from '../../src/testing/index.js';
import { CODEX_TEST_BINARY } from './codexHarness.js';
import { createVerificationPeer, verificationAccount, verificationModels } from './verificationPeer.js';

const FLAGS = { openai_base_url: 'https://api.openai.com/v1', cli_auth_credentials_store: 'ephemeral' };
const USER = { name: { type: 'user' }, config: { model_provider: 'openai' } };
const SYSTEM = { name: { type: 'system' }, config: {} };

type Schedule = NonNullable<Parameters<typeof createVerificationPeer>[0]>;
type Fixture = Schedule & {
  readonly key?: boolean;
  readonly options?: Partial<Parameters<typeof createVerifiedCodexProvider>[0]>;
};

export async function createVerifiedInstance(t: TestContext, { key = false, options, reads, ...schedule }: Fixture = {}) {
  const config = {
    ...CODEX_EFFECTIVE_CONFIGURATION.cases.unset.configRead.config,
    model_provider: 'openai', model_providers: {}, chatgpt_base_url: 'https://chatgpt.com/backend-api/',
    ...(key ? FLAGS : { openai_base_url: null }),
  };
  const layers = key ? [{ name: { type: 'sessionFlags' }, config: FLAGS }, USER, SYSTEM] : [USER, SYSTEM];
  const provider = { id: 'openai', name: 'OpenAI', canEdit: false, baseUrl: config.openai_base_url, settings: { type: 'openai' } };
  const peer = createVerificationPeer({ ...schedule, reads: {
    'config/read': () => ({ result: { config, layers } }),
    'modelProvider/list': () => ({ result: { defaultProviderId: 'openai', canChangeDefault: false, data: [provider] } }),
    'account/read': () => key ? undefined : { result: verificationAccount('user-one', 'workspace-one') },
    'model/list': verificationModels,
    ...reads,
  } });
  const controller = createVerifiedCodexProvider({
    binaryPath: CODEX_TEST_BINARY, homePath: guardedHome()!, env: {},
    ...(key && { credentials: { apiKey: 'sk-synthetic-verified-instance' } }),
    readAuthority: () => 'private-revision', readApproval: () => null, ...options, spawn: peer.spawn,
  });
  const instanceId = parseAgentInstanceId('codex-verified');
  const workingDirectory = await realpath(await mkdtemp(join(tmpdir(), 'codex-verified-')));
  const remove = () => rm(workingDirectory, { recursive: true, force: true });
  const definition = { providerKey: CODEX_PROVIDER_KEY, instanceId, driverConfiguration: { catalogWorkingDirectory: workingDirectory } };
  let instance: MaterializedAgentProviderInstance;
  try {
    instance = await controller.driver.materialize(definition);
  } catch (error) {
    await remove();
    throw error;
  }
  t.after(async () => {
    try {
      await instance.dispose();
      peer.assertClosed();
    } finally {
      await remove();
    }
  });
  return {
    instance, instanceId, workingDirectory, peer, controller, definition,
    discover: (signal?: AbortSignal) => controller.discover({ instanceId, workingDirectory, signal }),
  };
}
