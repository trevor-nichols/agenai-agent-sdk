// ------------------------------------------------------------------------------------------------
//                attachHarness.ts - The public OpenCode driver attached to a scripted `opencode serve` - Node test support
// ------------------------------------------------------------------------------------------------

import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { parseAgentProviderConversationId, type AgentSessionConfiguration } from '@agen-ai/agent-protocol';
import {
  createAgentProviderRegistry,
  type AgentProviderSession,
  type AgentCleanupOutcome,
  type ValidatedMaterializedAgentProviderInstance,
} from '@agen-ai/agent-runtime';

import { OPENCODE_PROVIDER_KEY } from '../../src/index.js';
import type { OpenCodeProviderOptions } from '../../src/node/index.js';
import { startScriptedOpenCodeServer, type OpenCodeScriptedScenario, type ScriptedOpenCodeServer } from '../../src/testing/index.js';
import { OPENCODE_TEST_INSTANCE, OPENCODE_TEST_SESSION, OPENCODE_TEST_SESSION_ID, openCodeSelectedConfiguration, untilOpenCodeDisposed } from './harness.js';
import { openCodeTestDriver } from './openCodeDriver.js';

export interface AttachedOpenCodeInstance {
  readonly instance: ValidatedMaterializedAgentProviderInstance;
  readonly dispose: () => Promise<AgentCleanupOutcome>;
}

/** One instance whose only configuration is `server: { kind: 'attach', url, password? }`, plus `driverConfiguration`. */
export async function createAttachedOpenCodeInstance(input: Readonly<{
  url: string;
  password?: string;
  options?: OpenCodeProviderOptions;
  driverConfiguration?: Readonly<Record<string, unknown>>;
}>): Promise<AttachedOpenCodeInstance> {
  const registry = await createAgentProviderRegistry({ drivers: [openCodeTestDriver(input.options)], definitions: [{
    providerKey: OPENCODE_PROVIDER_KEY, instanceId: OPENCODE_TEST_INSTANCE,
    driverConfiguration: { server: { kind: 'attach', url: input.url, ...(input.password === undefined ? {} : { password: input.password }) },
      ...input.driverConfiguration },
  }] });
  return { instance: registry.requireInstance(OPENCODE_TEST_INSTANCE), dispose: () => registry.dispose() };
}

export interface OpenCodeAttachHarness {
  readonly workspace: string;
  readonly instance: ValidatedMaterializedAgentProviderInstance;
  /** The server running now; `restartServer` replaces it. */
  readonly server: () => ScriptedOpenCodeServer;
  readonly requests: () => readonly Readonly<Record<string, any>>[];
  readonly createSession: (configuration?: AgentSessionConfiguration) => Promise<AgentProviderSession>;
  readonly resumeSession: (configuration?: AgentSessionConfiguration) => Promise<AgentProviderSession>;
  /** Brings a stopped server back at the same URL; with `persistReplay` it continues the recording. */
  readonly restartServer: () => Promise<void>;
  readonly dispose: () => Promise<void>;
}

/** A scripted server the application runs in a temporary workspace, and one instance attached to it. */
export async function createOpenCodeAttachHarness(scenario: OpenCodeScriptedScenario, input: Readonly<{
  password?: string;
  options?: OpenCodeProviderOptions;
}> = {}): Promise<OpenCodeAttachHarness> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agen-ai-opencode-attach-')));
  const [peer, workspace] = ['server', 'workspace'].map((name) => join(root, name)) as [string, string];
  for (const directory of [peer, workspace]) mkdirSync(directory, { mode: 0o700 });
  const start = (port?: number) => startScriptedOpenCodeServer({ directory: peer, cwd: workspace, scenario,
    ...(input.password === undefined ? {} : { password: input.password }), ...(port === undefined ? {} : { port }) });
  let server = await start();
  let attached: AttachedOpenCodeInstance;
  try {
    attached = await createAttachedOpenCodeInstance({ url: server.url, ...input });
  } catch (error) {
    await server.stop();
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
  const { instance } = attached;
  const opened: AgentProviderSession[] = [];
  const context = (configuration: AgentSessionConfiguration) => ({ sessionId: OPENCODE_TEST_SESSION_ID, workingDirectory: workspace, configuration });
  return {
    workspace, instance,
    server: () => server,
    requests: () => server.requests(),
    async createSession(configuration = openCodeSelectedConfiguration()) {
      const session = await instance.adapter.createSession({ ...context(configuration), onBindingCreated: () => undefined });
      opened.push(session);
      return session;
    },
    async resumeSession(configuration = openCodeSelectedConfiguration()) {
      if (instance.adapter.resumption.kind !== 'supported') throw new Error('resumption unsupported');
      const session = await instance.adapter.resumption.resumeSession({ ...context(configuration),
        binding: { conversationId: parseAgentProviderConversationId(OPENCODE_TEST_SESSION) } });
      opened.push(session);
      return session;
    },
    async restartServer() {
      server = await start(Number(new URL(server.url).port));
    },
    async dispose() {
      try {
        for (const session of opened) await Promise.resolve(session.close({ reason: 'shutdown' })).catch(() => undefined);
        // Work still owed to the attached OpenCode (a write it never answered) is the instance's report, never the harness's failure.
        if (await untilOpenCodeDisposed(instance)) await attached.dispose().catch(() => undefined);
        else await attached.dispose();
      } finally {
        await server.stop();
        rmSync(root, { recursive: true, force: true });
      }
    },
  };
}
