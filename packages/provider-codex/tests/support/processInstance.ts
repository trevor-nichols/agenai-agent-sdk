// ------------------------------------------------------------------------------------------------
//                processInstance.ts - A Codex instance from the public driver whose every spawn the test decides - Dependencies: agent-runtime, testing
// ------------------------------------------------------------------------------------------------

import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';

import { parseAgentInstanceId, parseAgentProviderKey } from '@agen-ai/agent-protocol';
import {
  createAgentProviderRegistry,
  type AgentProviderRegistry,
  type ValidatedMaterializedAgentProviderInstance,
} from '@agen-ai/agent-runtime';

import type { CodexInstanceConfiguration } from '../../src/index.js';
import type { CodexProviderOptions } from '../../src/node/index.js';
import { createCodexProviderDriver } from '../../src/node/index.js';
import { CODEX_TEST_BINARY } from './codexHarness.js';
import type { CodexAppServerProcess, CodexAppServerPurpose } from '../../src/node/processTransport.js';
import type { CodexAppServerOutboundMessage } from '../../src/node/protocol.js';
import {
  createCodexScriptResponder,
  createCodexScriptState,
  createScriptedCodexProcess,
  type ScriptedCodexProcess,
} from '../../src/testing/index.js';

export type ProviderDiagnostic = Parameters<NonNullable<CodexProviderOptions['onDiagnostic']>>[0];

export interface CodexProcessInstance {
  readonly registry: AgentProviderRegistry;
  readonly instance: ValidatedMaterializedAgentProviderInstance;
  /** Every diagnostic `onDiagnostic` received, in order. */
  readonly diagnostics: ProviderDiagnostic[];
  readonly spawned: readonly Readonly<{ purpose: CodexAppServerPurpose; command: string; scripted?: ScriptedCodexProcess }>[];
  /** A real directory, resolved with `realpath`: the catalog's and the sessions' working directory and `HOME`. */
  readonly workingDirectory: string;
}

/** What one spawn does: answer from the recordings unless `skip` holds back a message, throw, or hand over a process. */
export type CodexSpawnBehavior =
  | Readonly<{ kind: 'answer'; skip?: (message: CodexAppServerOutboundMessage) => boolean; stubborn?: boolean }>
  | Readonly<{ kind: 'throw' }>;

/** Makes a scripted Codex ignore the end of its input and signals, so its close cannot stop it; the returned function lets it die. */
function stubborn(codex: ScriptedCodexProcess): () => void {
  const release = codex.ignoreShutdown();
  return () => { release(); codex.process.kill('SIGKILL'); };
}

export async function createCodexProcessInstance(t: TestContext, input: Readonly<{
  configuration?: CodexInstanceConfiguration;
  /** Find Codex on the child's PATH instead of the harness's configured binary. */
  discover?: boolean;
  options?: Omit<CodexProviderOptions, 'spawn' | 'onDiagnostic'>;
  spawn?: (purpose: CodexAppServerPurpose) => CodexSpawnBehavior;
}> = {}): Promise<CodexProcessInstance> {
  const workingDirectory = await realpath(await mkdtemp(join(tmpdir(), 'codex-process-instance-')));
  const diagnostics: ProviderDiagnostic[] = [];
  const spawned: { purpose: CodexAppServerPurpose; command: string; scripted?: ScriptedCodexProcess }[] = [];
  const releases: (() => void)[] = [];
  const state = createCodexScriptState();
  const driver = createCodexProviderDriver({
    ...input.options,
    onDiagnostic: (diagnostic) => { diagnostics.push(diagnostic); },
    spawn(command, _args, options): CodexAppServerProcess {
      const behavior = input.spawn?.(options.purpose) ?? { kind: 'answer' };
      if (behavior.kind === 'throw') {
        spawned.push({ purpose: options.purpose, command });
        throw new Error('spawn EACCES');
      }
      const respond = createCodexScriptResponder({}, state);
      const scripted = createScriptedCodexProcess([], (message, codex) => {
        if (behavior.skip?.(message)) return;
        for (const answer of respond(message)) codex.push(answer);
      });
      if (behavior.stubborn) releases.push(stubborn(scripted));
      spawned.push({ purpose: options.purpose, command, scripted });
      return scripted.process;
    },
  });
  const instanceId = parseAgentInstanceId('codex-process-instance');
  const registry = await createAgentProviderRegistry({
    drivers: [driver],
    definitions: [{
      providerKey: parseAgentProviderKey('codex'),
      instanceId,
      driverConfiguration: {
        ...(input.discover ? {} : { binaryPath: CODEX_TEST_BINARY }),
        catalogWorkingDirectory: workingDirectory,
        ...input.configuration,
        env: { HOME: workingDirectory, ...input.configuration?.env },
      },
    }],
  });
  t.after(async () => {
    for (const release of releases) release();
    await registry.dispose().catch(() => undefined);
    await rm(workingDirectory, { recursive: true, force: true });
  });
  return { registry, instance: registry.requireInstance(instanceId), diagnostics, spawned, workingDirectory };
}
