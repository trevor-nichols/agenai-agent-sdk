// ------------------------------------------------------------------------------------------------
//                codexHarness.ts - A Codex instance from the public driver, through the runtime registry
// ------------------------------------------------------------------------------------------------

import './requireHomeGuard.js';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  parseAgentInstanceId,
  parseAgentProviderKey,
  parseAgentSessionId,
  type AgentSessionConfiguration,
} from '@agen-ai/agent-protocol';
import {
  createAgentProviderRegistry,
  type AgentCreateSessionInput,
  type AgentProviderRegistry,
  type AgentValidatedProviderAdapter,
  type ValidatedMaterializedAgentProviderInstance,
} from '@agen-ai/agent-runtime';

import type { CodexInstanceConfiguration } from '../../src/index.js';
import type { CodexProviderOptions } from '../../src/node/index.js';
import { createCodexProviderDriver } from '../../src/node/index.js';
import type { CodexAppServerProcessSpawnOptions } from '../../src/node/processTransport.js';
import {
  createCodexScriptResponder,
  createCodexScriptState,
  createScriptedCodexProcess,
  type CodexScript,
  type ScriptedCodexProcess,
} from '../../src/testing/index.js';
import { codexTestConfiguration } from './testConfiguration.js';

export const CODEX_TEST_BINARY = '/usr/local/bin/codex';

export type CodexTestProcesses =
  | readonly ScriptedCodexProcess[]
  | ((options: CodexAppServerProcessSpawnOptions, args: readonly string[]) => ScriptedCodexProcess);

export interface CodexTestInstanceInput {
  /** Session, login, quota and environment processes: handed out in order, or chosen per spawn. */
  readonly processes?: CodexTestProcesses;
  /** How readiness and settings probes answer; default a recorded ChatGPT login with recorded models. */
  readonly probe?: CodexScript;
  readonly configuration?: CodexInstanceConfiguration;
  readonly options?: Omit<CodexProviderOptions, 'spawn'>;
  readonly instanceId?: string;
}

export interface CodexSpawnRecord {
  readonly purpose: CodexAppServerProcessSpawnOptions['purpose'];
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
}

export interface CodexTestInstance {
  readonly registry: AgentProviderRegistry;
  readonly instance: ValidatedMaterializedAgentProviderInstance;
  readonly adapter: AgentValidatedProviderAdapter;
  /** A real directory, resolved with `realpath`, where sessions run. */
  readonly workingDirectory: string;
  readonly spawned: readonly CodexSpawnRecord[];
  readonly dispose: () => Promise<void>;
}

/** Probes answer from the recordings; every other process comes from the test, so its traffic is exact. */
export async function createCodexTestInstance(input: CodexTestInstanceInput = {}): Promise<CodexTestInstance> {
  const workingDirectory = await realpath(await mkdtemp(join(tmpdir(), 'codex-provider-test-')));
  const spawned: CodexSpawnRecord[] = [];
  const queue = Array.isArray(input.processes) ? [...input.processes] : [];
  const probeState = createCodexScriptState();
  const driver = createCodexProviderDriver({
    ...input.options,
    spawn(_command, args, options) {
      spawned.push({ purpose: options.purpose, args, cwd: options.cwd, env: { ...options.env } });
      if (options.purpose === 'probe') {
        const respond = createCodexScriptResponder(input.probe ?? {}, probeState);
        return createScriptedCodexProcess([], (message, process) => {
          for (const answer of respond(message)) process.push(answer);
        }).process;
      }
      const next = typeof input.processes === 'function' ? input.processes(options, args) : queue.shift();
      if (!next) throw new Error(`No scripted Codex process for ${options.purpose}.`);
      return next.process;
    },
  });
  const instanceId = parseAgentInstanceId(input.instanceId ?? 'codex-test');
  const registry = await createAgentProviderRegistry({
    drivers: [driver],
    definitions: [{
      providerKey: parseAgentProviderKey('codex'),
      instanceId,
      driverConfiguration: { binaryPath: CODEX_TEST_BINARY, catalogWorkingDirectory: workingDirectory, ...input.configuration },
    }],
  });
  const instance = registry.requireInstance(instanceId);
  return Object.freeze({
    registry,
    instance,
    adapter: instance.adapter,
    workingDirectory,
    spawned,
    async dispose() {
      try {
        await registry.dispose();
      } finally {
        await rm(workingDirectory, { recursive: true, force: true });
      }
    },
  });
}

/** A session context in the harness's working directory. */
export function codexSessionInput(
  harness: Pick<CodexTestInstance, 'workingDirectory'>,
  overrides: Partial<Omit<AgentCreateSessionInput, 'sessionId'>> & Readonly<{ sessionId?: string; configuration?: AgentSessionConfiguration }> = {},
): AgentCreateSessionInput {
  const { sessionId, ...rest } = overrides;
  return {
    sessionId: parseAgentSessionId(sessionId ?? 'codex-session-101'),
    workingDirectory: harness.workingDirectory,
    configuration: codexTestConfiguration('codex-configuration-1'),
    onBindingCreated: () => undefined,
    ...rest,
  };
}
