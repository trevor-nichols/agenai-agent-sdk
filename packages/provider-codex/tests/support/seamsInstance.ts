// ------------------------------------------------------------------------------------------------
//                seamsInstance.ts - A Codex instance whose every spawn, probes included, is recorded with its traffic
// ------------------------------------------------------------------------------------------------

import './requireHomeGuard.js';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { parseAgentInstanceId, parseAgentProviderKey } from '@agen-ai/agent-protocol';
import { createAgentProviderRegistry, type ValidatedMaterializedAgentProviderInstance } from '@agen-ai/agent-runtime';

import type { CodexProviderOptions } from '../../src/node/index.js';
import { createCodexProviderDriver } from '../../src/node/index.js';
import type { CodexAppServerPurpose } from '../../src/node/processTransport.js';
import type { CodexAppServerInboundMessage, CodexJsonObject, CodexJsonValue } from '../../src/node/protocol.js';
import { createCodexScriptResponder, createScriptedCodexProcess, type ScriptedCodexProcess } from '../../src/testing/index.js';
import { CODEX_TEST_BINARY } from './codexHarness.js';

export interface SeamsSpawn {
  readonly command: string;
  readonly args: readonly string[];
  readonly purpose: CodexAppServerPurpose;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly codex: ScriptedCodexProcess;
}

export interface SeamsInstanceInput {
  /** The instance's `driverConfiguration`; `catalogWorkingDirectory` defaults to the working directory. */
  readonly configuration?: Readonly<Record<string, unknown>>;
  /** Driver options; `binaryPath` defaults to the test binary. */
  readonly options?: Omit<CodexProviderOptions, 'spawn'>;
  /** The Codex for the n-th spawn of a purpose (from 0); undefined answers from the recordings. */
  readonly codex?: (purpose: CodexAppServerPurpose, index: number) => ScriptedCodexProcess | undefined;
}

type CodexAnswer = Readonly<{ result: CodexJsonValue }> | Readonly<{ error: Readonly<{ code: number; message: string }> }>;

/** Answers every request from the recordings, except the methods given another answer. */
export function recordedCodex(answers: Readonly<Record<string, CodexAnswer>> = {}): ScriptedCodexProcess {
  const respond = createCodexScriptResponder({});
  return createScriptedCodexProcess([], (message, codex) => {
    const answer = 'method' in message && 'id' in message ? answers[message.method] : undefined;
    const replies = answer && 'id' in message ? [{ id: message.id, ...answer } as CodexAppServerInboundMessage] : respond(message);
    for (const reply of replies) codex.push(reply);
  });
}

/** The requests the provider sent this Codex, as `[method, params]`. */
export function sentRequests(codex: ScriptedCodexProcess): [string, CodexJsonObject | undefined][] {
  return codex.sentMessages.flatMap((message) => 'id' in message && 'method' in message
    ? [[message.method, message.params as CodexJsonObject | undefined] as [string, CodexJsonObject | undefined]]
    : []);
}

export async function createSeamsInstance(input: SeamsInstanceInput = {}) {
  const workingDirectory = await realpath(await mkdtemp(join(tmpdir(), 'codex-seams-')));
  const spawns: SeamsSpawn[] = [];
  const driver = createCodexProviderDriver({
    binaryPath: CODEX_TEST_BINARY,
    ...input.options,
    spawn(command, args, options) {
      const index = spawns.filter((spawn) => spawn.purpose === options.purpose).length;
      const codex = input.codex?.(options.purpose, index) ?? recordedCodex();
      spawns.push({ command, args, purpose: options.purpose, cwd: options.cwd, env: { ...options.env }, codex });
      return codex.process;
    },
  });
  const instanceId = parseAgentInstanceId('codex-seams');
  let instance: ValidatedMaterializedAgentProviderInstance;
  let registry: Awaited<ReturnType<typeof createAgentProviderRegistry>>;
  try {
    registry = await createAgentProviderRegistry({
      drivers: [driver],
      definitions: [{
        providerKey: parseAgentProviderKey('codex'),
        instanceId,
        driverConfiguration: { catalogWorkingDirectory: workingDirectory, ...input.configuration },
      }],
    });
    instance = registry.requireInstance(instanceId);
  } catch (error) {
    await rm(workingDirectory, { recursive: true, force: true });
    throw error;
  }
  return Object.freeze({
    instance,
    workingDirectory,
    spawns,
    async dispose() {
      try {
        await registry.dispose();
      } finally {
        await rm(workingDirectory, { recursive: true, force: true });
      }
    },
  });
}
