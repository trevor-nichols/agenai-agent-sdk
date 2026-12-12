// ------------------------------------------------------------------------------------------------
//                fixesProbedInstance.ts - A Codex instance whose probes answer given model/list or config/read - Dependencies: driver, testing
// ------------------------------------------------------------------------------------------------

import './requireHomeGuard.js';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { parseAgentInstanceId, parseAgentProviderKey } from '@agen-ai/agent-protocol';
import {
  createAgentProviderRegistry,
  type AgentProviderAdapter,
  type AgentProviderDriver,
  type AgentValidatedProviderAdapter,
  type MaterializedAgentProviderInstance,
  type ValidatedMaterializedAgentProviderInstance,
} from '@agen-ai/agent-runtime';

import type { CodexProviderOptions } from '../../src/node/index.js';
import { createCodexProviderDriver } from '../../src/node/index.js';
import type { CodexJsonValue } from '../../src/node/protocol.js';
import {
  createCodexScriptResponder,
  createCodexScriptState,
  createScriptedCodexProcess,
  type ScriptedCodexProcess,
} from '../../src/testing/index.js';
import { CODEX_TEST_BINARY } from './codexHarness.js';

/** Probe methods whose recorded answers a test replaces. */
export type CodexProbeAnswers = Readonly<Partial<Record<'model/list' | 'config/read' | 'permissionProfile/list', CodexJsonValue>>>;

export interface ProbedCodexInstanceInput {
  readonly probeAnswers?: CodexProbeAnswers;
  /** Called for every session process the instance spawns. */
  readonly session: (workingDirectory: string) => ScriptedCodexProcess;
  readonly options?: Omit<CodexProviderOptions, 'spawn'>;
}

interface ProbedCodexResources<Instance, Adapter> {
  readonly instance: Instance;
  readonly adapter: Adapter;
  readonly workingDirectory: string;
  /** Every session process, in spawn order. */
  readonly sessions: readonly ScriptedCodexProcess[];
  readonly dispose: () => Promise<void>;
}

export type ProbedCodexInstance = ProbedCodexResources<ValidatedMaterializedAgentProviderInstance, AgentValidatedProviderAdapter>;
export type MaterializedProbedCodexInstance = ProbedCodexResources<MaterializedAgentProviderInstance, AgentProviderAdapter>;

const INSTANCE_ID = parseAgentInstanceId('codex-probed');

async function probedDriver(input: ProbedCodexInstanceInput) {
  const workingDirectory = await realpath(await mkdtemp(join(tmpdir(), 'codex-provider-probed-')));
  const sessions: ScriptedCodexProcess[] = [];
  const probeState = createCodexScriptState();
  const answers: Readonly<Record<string, CodexJsonValue | undefined>> = input.probeAnswers ?? {};
  const driver: AgentProviderDriver = createCodexProviderDriver({
    ...input.options,
    spawn(_command, _args, options) {
      if (options.purpose !== 'probe') {
        const session = input.session(workingDirectory);
        sessions.push(session);
        return session.process;
      }
      const respond = createCodexScriptResponder({}, probeState);
      return createScriptedCodexProcess([], (message, process) => {
        const answer = 'method' in message && 'id' in message ? answers[message.method] : undefined;
        if (answer !== undefined && 'id' in message) {
          process.push({ id: message.id, result: answer });
          return;
        }
        for (const reply of respond(message)) process.push(reply);
      }).process;
    },
  });
  const definition = {
    providerKey: parseAgentProviderKey('codex'),
    instanceId: INSTANCE_ID,
    driverConfiguration: { binaryPath: CODEX_TEST_BINARY, catalogWorkingDirectory: workingDirectory },
  };
  return { driver, definition, workingDirectory, sessions };
}

function resources<Instance, Adapter>(
  instance: Instance & { readonly adapter: Adapter },
  probed: Awaited<ReturnType<typeof probedDriver>>,
  dispose: () => Promise<unknown> | unknown,
): ProbedCodexResources<Instance, Adapter> {
  return Object.freeze({
    instance,
    adapter: instance.adapter,
    workingDirectory: probed.workingDirectory,
    sessions: probed.sessions,
    async dispose() {
      try {
        await dispose();
      } finally {
        await rm(probed.workingDirectory, { recursive: true, force: true });
      }
    },
  });
}

/**
 * `createCodexTestInstance` answers probes from the recorded `model/list` and `config/read`; this
 * instance answers the given ones instead, so what Codex reports about its models and the member's
 * configuration reaches the instance and session catalogs and the settings a session sends.
 */
export async function createProbedCodexInstance(input: ProbedCodexInstanceInput): Promise<ProbedCodexInstance> {
  const probed = await probedDriver(input);
  const registry = await createAgentProviderRegistry({ drivers: [probed.driver], definitions: [probed.definition] });
  return resources(registry.requireInstance(INSTANCE_ID), probed, () => registry.dispose());
}

/**
 * The driver's own instance, without the runtime's validation. The runtime retires a session whose turn
 * failed after entry, so only the provider's session can show what it carries into its next turn.
 */
export async function materializeProbedCodexInstance(input: ProbedCodexInstanceInput): Promise<MaterializedProbedCodexInstance> {
  const probed = await probedDriver(input);
  const instance = await probed.driver.materialize(probed.definition);
  return resources(instance, probed, () => instance.dispose());
}
