// ------------------------------------------------------------------------------------------------
//                conformance.test.ts - Runtime conformance over Grok's recorded traffic
// ------------------------------------------------------------------------------------------------

import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { parseAgentInstanceId, parseAgentOperationId, parseAgentOperationInvocationId, parseAgentProviderHistoryAnchor, parseAgentSessionId, parseAgentTurnId } from '@agen-ai/agent-protocol';
import { createAgentProviderRegistry } from '@agen-ai/agent-runtime';
import { findConfigurationDependentOptionsIssue, runAgentProviderConformance } from '@agen-ai/agent-runtime/testing';
import { createGrokBuildCapabilities } from '@agen-ai/provider-grok-build';
import { createGrokBuildProviderDriver } from '@agen-ai/provider-grok-build/node';
import {
  createScriptedGrokBuildProcess, grokBuildConfigOption, readGrokBuildFixture, replayGrokBuildTurn, writeScriptedGrokBuildExecutable,
  type GrokBuildJson, type GrokBuildRecordedStep,
} from '@agen-ai/provider-grok-build/testing';

import { createGrokBuildAdapterHarness, grokBuildSessionContext, grokBuildTurnCommand } from './support/grokBuildAdapterTestHarness.js';
import { effortEntry, grokBuildOpening, initializeWith, selectField, sessionCatalog } from './support/grokBuildReasoningEfforts.js';
import { A, B, PLAIN, X, OMITTED, modelState, newReply, plainModel, setter } from './support/grokBuildWritePaths.js';

test('Grok passes runtime conformance over its recorded ACP session and native controls', { timeout: 20_000 }, async (t) => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'agen-ai-grok-conformance-')));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const binaryPath = await writeScriptedGrokBuildExecutable({ directory: cwd });
  const interruption = Promise.withResolvers<void>();
  const steps = (path: string) => readGrokBuildFixture<{ turn: GrokBuildRecordedStep[] }>(path, cwd).turn;
  // W1, W2, W4, W5, W12, W13, R1: recorded A and a native-shaped non-reasoning model.
  const transitionSessionId = parseAgentSessionId('grok-conformance:transition');
  const transitionTurn = (step: number) => ({
    ...grokBuildTurnCommand(), turnId: parseAgentTurnId(`grok-conformance:transition:${step}`),
  });
  const turns = [transitionTurn(1), transitionTurn(2), transitionTurn(3)] as const;
  const transitionPrompts = new Set(turns.map(({ turnId }) => `agenai-turn-${turnId}`));
  const peer = createScriptedGrokBuildProcess({
    freshSessionIds: true,
    initialize: initializeWith(modelState(A, plainModel())),
    sessionNew: newReply(B, 'high', modelState(B, plainModel())),
    onRequest(message): GrokBuildJson | undefined {
      if (message.method === '_x.ai/interject') return { result: { status: 'queued' } };
      if (message.method !== '_x.ai/session/fork') return;
      const params = message.params as { sourceSessionId: string; newCwd: string; targetPromptIndex: number };
      assert.equal(params.targetPromptIndex, 0);
      return { newSessionId: 'grok-conformance-native-fork', parentSessionId: params.sourceSessionId, newCwd: params.newCwd };
    },
    sessionLoad: { configOptions: [grokBuildConfigOption('permission_mode', 'auto')] },
    async onPrompt(turn) {
      if (transitionPrompts.has(turn.promptId)) return { stopReason: 'end_turn' };
      const { prompt } = turn.prompt.params as { prompt: { text?: string }[] };
      if (prompt[0]?.text === 'hold for interruption') {
        await interruption.promise;
        return { stopReason: 'cancelled', _meta: { promptId: turn.promptId } };
      }
      const path = prompt[0]?.text === '/compact' ? 'v1.0.88/compact.json' : 'v1.0.77/subagent-permission.json';
      return replayGrokBuildTurn(turn, steps(path));
    },
    onCancel() { interruption.resolve(); },
  });
  const driver = createGrokBuildProviderDriver({
    binaryPath, catalogWorkingDirectory: cwd, processFactory: peer.processFactory,
    env: { PATH: '/usr/bin:/bin', HOME: cwd },
  });
  const definition = { providerKey: driver.providerKey, instanceId: parseAgentInstanceId('grok-conformance'), driverConfiguration: {} };
  const registry = await createAgentProviderRegistry({ drivers: [driver], definitions: [definition] });
  try {
    assert.deepEqual(registry.requireInstance(definition.instanceId).capabilities, createGrokBuildCapabilities());
  } finally {
    await registry.dispose();
  }
  const report = await runAgentProviderConformance({
    driver,
    definition,
    workingDirectory: cwd,
    configuration: grokBuildSessionContext().configuration,
    modelTransition: {
      sessionId: transitionSessionId, turns,
      fixture: {
        modelKey: 'model', dependentKey: 'reasoning_effort', a: { model: A, value: X }, b: { model: PLAIN },
        settlement: 'completed', warningCode: OMITTED,
        nativeTrace: {
          readPosition: () => peer.received.length,
          readRecords(binding) {
            const firstPrompt = peer.received.find(({ method, params }) => method === 'session/prompt'
              && (params as { _meta?: { promptId?: string } })._meta?.promptId === `agenai-turn-${turns[0].turnId}`);
            assert.equal((firstPrompt?.params as { sessionId?: string } | undefined)?.sessionId, binding.conversationId);
            const records = peer.received.map((frame, logPosition) => ({ write: setter(frame), logPosition }));
            return records.flatMap(({ write, logPosition }): ({ sessionId: typeof transitionSessionId; logPosition: number }
              & ({ model: string } | { value: string }))[] => {
              if (write?.sessionId !== binding.conversationId) return [];
              const position = { sessionId: transitionSessionId, logPosition };
              if (write.configId === 'model') return [{ ...position, model: write.value }];
              return write.configId === 'reasoning_effort' ? [{ ...position, value: write.value }] : [];
            });
          },
        },
      },
    },
    authenticationFlows: ['browser', 'device_code'],
    authenticationReadTimeoutMs: 3_000,
    createSessionId: parseAgentSessionId('grok-conformance:create'),
    resumeSessionId: parseAgentSessionId('grok-conformance:resume'),
    branchSessionId: parseAgentSessionId('grok-conformance:branch'),
    branchSource(binding, turnId) {
      const scope = createHash('sha256').update(JSON.stringify([binding.conversationId, turnId, 0, cwd])).digest('base64url');
      return { sessionId: parseAgentSessionId('grok-conformance:create'), binding, throughTurn: {
        turnId, historyAnchor: parseAgentProviderHistoryAnchor(`grok-fork-v1:0:${scope}:${Buffer.from(cwd).toString('base64url')}`),
      } };
    },
    abortedSessionId: parseAgentSessionId('grok-conformance:abort'),
    interruptionSessionId: parseAgentSessionId('grok-conformance:interrupt'),
    turn: grokBuildTurnCommand(),
    interruptionTurn: { ...grokBuildTurnCommand(), turnId: parseAgentTurnId('grok-conformance:held'), parts: [
      { type: 'text', text: 'hold for interruption' },
    ] },
    configurationSelection: {
      key: 'permission_mode', expectedCatalogRevision: 1, expectedFieldRevision: 1,
      value: { fieldKind: 'single_select', optionId: 'auto' },
    },
    operationInvocation: {
      invocationId: parseAgentOperationInvocationId('grok-conformance:compact'), operationId: parseAgentOperationId('compact-context'),
      expectedRevision: 1, values: [],
    },
    resolutionFor(request) {
      assert.equal(request.requestKind, 'approval');
      const option = request.options.find(({ optionId }) => optionId === 'allow-once');
      assert.ok(option);
      return { requestKind: 'approval', requestId: request.requestId, disposition: 'selected', optionId: option.optionId };
    },
  });
  assert.equal(report.providerKey, 'grok_build');
  const expectedChecks = ['instance_configuration', 'instance_input_capability', 'authentication_state',
    'authentication_flow', 'authentication_read_beside_login', 'collaboration', 'operations', 'request_resolution',
    'interruption', 'resume_session', 'idempotent_disposal', 'model_transition'];
  assert.deepEqual(expectedChecks.filter((check) => !report.checks.includes(check)), []);
  assert.equal(peer.received.filter((frame) => frame.method === '_x.ai/interject').length, 1);
  assert.deepEqual(peer.received.filter((frame) => frame.method === undefined).map((frame) => frame.result), [
    { outcome: { outcome: 'selected', optionId: 'allow-once' } },
    { outcome: { outcome: 'selected', optionId: 'allow-once' } },
  ]);
  t.diagnostic(`runtime conformance completed ${report.checks.length} named checks`);
});

test("a session opened on grok-4.7 offers every effort of its current model option's own menu", async (t) => {
  // The shared runner opens at Grok default, which carries no menu, so its list-time check has nothing to compare there.
  const harness = createGrokBuildAdapterHarness('scripted', [], [], { configuration: grokBuildOpening('grok-4.7') });
  t.after(harness.cleanup);
  const catalog = await sessionCatalog(harness);
  assert.equal(selectField(catalog, 'model').currentValue, 'grok-4.7');
  // Control: the check alone also passes on a catalog without menus.
  assert.equal(findConfigurationDependentOptionsIssue(catalog), undefined);
  assert.deepEqual(effortEntry(catalog, 'grok-4.7')?.options.map(({ optionId }) => optionId), ['grok-default', 'high', 'low', 'medium', 'xhigh']);
});
