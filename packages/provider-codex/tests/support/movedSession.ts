// ------------------------------------------------------------------------------------------------
//                movedSession.ts - A resumed session on the model's Codex with a setting a first turn moved, for the close's edge tests - Dependencies: sessionModelCodex, fixesProbedInstance
// ------------------------------------------------------------------------------------------------

import './requireHomeGuard.js';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';

import { parseAgentOperationId, parseAgentOperationInvocationId, parseAgentProviderConversationId, parseAgentTurnId } from '@agen-ai/agent-protocol';
import type { AgentProviderOutputObserver } from '@agen-ai/agent-runtime';

import { CODEX_COMPACT_CONTEXT_OPERATION_ID } from '../../src/node/interactionCatalog.js';
import type { ScriptedCodexProcess } from '../../src/testing/index.js';
import { codexSessionInput } from './codexHarness.js';
import { applySelection } from './effectiveConfigurationInstance.js';
import { materializeProbedCodexInstance, type ProbedCodexInstanceInput } from './fixesProbedInstance.js';
import { createModelCodex, MODEL_THREAD, type ModelCodex } from './sessionModelCodex.js';
import { codexTestConfiguration } from './testConfiguration.js';

/** A resumed session on the model's Codex, with `approval_policy` moved to `never` by a first turn. */
export async function movedSession(t: TestContext, requestTimeoutMs: number, instrumentFirst?: (process: ScriptedCodexProcess) => void,
  extraOptions: Partial<NonNullable<ProbedCodexInstanceInput['options']>> = {}) {
  const world = createModelCodex();
  const reasons: string[] = [];
  const harness = await materializeProbedCodexInstance({
    session: () => {
      const process = world.spawn();
      if (world.processes.length === 1) instrumentFirst?.(process);
      return process;
    },
    options: {
      environmentAuthority: () => 'fixed',
      onDiagnostic: ({ reasonCode }) => reasons.push(reasonCode),
      limits: { requestTimeoutMs, terminationGracePeriodMs: 600, terminationKillWaitMs: 100 },
      ...extraOptions,
    },
  });
  t.after(() => harness.dispose());
  assert.equal(harness.adapter.resumption.kind, 'supported');
  const { sessionId, workingDirectory } = codexSessionInput(harness);
  const session = await harness.adapter.resumption.resumeSession({
    sessionId, workingDirectory,
    configuration: codexTestConfiguration('edges', { approval_policy: 'codex-default', sandbox_mode: 'codex-default', model: 'codex-default' }),
    binding: { conversationId: parseAgentProviderConversationId(MODEL_THREAD) },
  });
  const turn = (name: string, signal?: AbortSignal) => Array.fromAsync(session.startTurn({
    turnId: parseAgentTurnId(name), interactionMode: 'default', parts: [{ type: 'text', text: 'Continue.' }], ...(signal === undefined ? {} : { signal }),
  }).outputs);
  await applySelection(session, 'approval_policy', 'never');
  await turn('move-setting');
  assert.equal(world.thread().approval, 'never');
  const compaction = (onOutput: AgentProviderOutputObserver) => {
    assert.equal(session.operations.kind, 'supported');
    return Promise.resolve(session.operations.invokeOperation({
      invocation: { invocationId: parseAgentOperationInvocationId('compact'), operationId: parseAgentOperationId(CODEX_COMPACT_CONTEXT_OPERATION_ID), expectedRevision: 1, values: [] },
      observationTurnId: parseAgentTurnId('compact'),
      onOutput,
    }));
  };
  return { harness, session, world, turn, compaction, reasons, process: () => harness.sessions[0]! };
}

/** What Codex received from `cutoff` on: each request's method, the native turn running, and its turn or approval policy. */
export const writesAfter = (world: ModelCodex, cutoff: number) => world.log.slice(cutoff)
  .flatMap((row) => row.kind === 'received' ? [[row.method, row.running, row.params.turnId ?? row.params.approvalPolicy]] : []);

export const notRestored = (reasons: readonly string[]) => reasons.filter((reason) => reason === 'codex_settings_not_restored').length;
