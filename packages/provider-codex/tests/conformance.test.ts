// ------------------------------------------------------------------------------------------------
//                conformance.test.ts - The runtime's provider conformance suite on the scripted Codex - Dependencies: agent-runtime/testing
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  parseAgentGeneratedResourceId,
  parseAgentInstanceId,
  parseAgentOperationId,
  parseAgentOperationInvocationId,
  parseAgentProviderHistoryAnchor,
  parseAgentProviderKey,
  parseAgentSessionId,
  parseAgentTurnId,
  type AgentRequest,
} from '@agen-ai/agent-protocol';
import { runAgentProviderConformance } from '@agen-ai/agent-runtime/testing';

import { createCodexCapabilities } from '../src/capabilities.js';
import { createCodexProviderDriver } from '../src/node/index.js';
import { codexLocalId } from '../src/node/mapperEvent.js';
import { CODEX_RECORDED_TURNS, createScriptedCodexSpawn, type CodexRecordedTurn } from '../src/testing/index.js';
import { CODEX_TEST_BINARY } from './support/codexHarness.js';
import { codexTestConfiguration } from './support/testConfiguration.js';

const ONE_PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

/** A turn whose final answer is `text`, as Codex reports it with `phase: 'final_answer'`. */
function answeredTurn(turnId: string, text: string): CodexRecordedTurn {
  const thread = 'thread-answer';
  const item = { type: 'agentMessage', id: `${turnId}-message`, text, phase: 'final_answer' };
  return {
    threadId: thread,
    turnId,
    beforeApproval: [
      { method: 'turn/started', params: { threadId: thread, turn: { id: turnId, items: [], status: 'inProgress' } } },
      { method: 'item/completed', params: { threadId: thread, turnId, item } },
      { method: 'turn/completed', params: { threadId: thread, turn: { id: turnId, items: [], status: 'completed' } } },
    ],
    afterApproval: [],
  } as CodexRecordedTurn;
}

const turn = (id: string, text: string) => ({
  turnId: parseAgentTurnId(id), interactionMode: 'default' as const, parts: [{ type: 'text' as const, text }],
});

function accept(request: AgentRequest) {
  assert.equal(request.requestKind, 'approval');
  if (request.requestKind !== 'approval') return undefined;
  return { requestKind: 'approval' as const, requestId: request.requestId, disposition: 'selected' as const, optionId: request.options[0]!.optionId };
}

test('runAgentProviderConformance passes for a Codex instance on the scripted app-server', async (t) => {
  const workingDirectory = await realpath(await mkdtemp(join(tmpdir(), 'codex-conformance-')));
  t.after(() => rm(workingDirectory, { recursive: true, force: true }));
  const imagePath = join(workingDirectory, 'generated.png');
  await writeFile(imagePath, ONE_PIXEL_PNG);
  const native = CODEX_RECORDED_TURNS['native-subagent-turn'];
  const refs = { threadId: native.threadId, turnId: native.turnId };
  const plan = { id: 'conformance-final-plan', type: 'plan' };
  const reviewedPlan: CodexRecordedTurn = { ...native, afterApproval: [
    ...native.afterApproval.slice(0, -1),
    { method: 'item/started', params: { ...refs, item: { ...plan, text: '' } } },
    { method: 'item/plan/delta', params: { ...refs, itemId: plan.id, delta: 'Draft plan.' } },
    { method: 'item/completed', params: { ...refs, item: { ...plan, text: 'Run the complete test suite.' } } },
    native.afterApproval.at(-1)!,
  ] };
  const scripted = createScriptedCodexSpawn({
    imagePath,
    turnsByPrompt: {
      'Write parser tests.': reviewedPlan,
      'Wait for approval.': 'native-subagent-turn',
      'Report the first title.': answeredTurn('turn-structured-1', '{"title":"Parser tests"}'),
      'Report the second title.': answeredTurn('turn-structured-2', '{"title":"Lexer tests","count":2}'),
      'Summarize.': answeredTurn('turn-plain', 'Done.'),
    },
  });
  const definition = {
    providerKey: parseAgentProviderKey('codex'),
    instanceId: parseAgentInstanceId('codex-conformance'),
    driverConfiguration: { binaryPath: CODEX_TEST_BINARY, catalogWorkingDirectory: workingDirectory },
  };

  const report = await runAgentProviderConformance({
    driver: createCodexProviderDriver({ spawn: scripted.spawn }),
    definition,
    workingDirectory,
    configuration: codexTestConfiguration('codex-conformance-configuration'),
    authenticationFlows: ['device_code', 'browser'],
    configurationSelection: {
      key: 'model', expectedCatalogRevision: 1, expectedFieldRevision: 1,
      value: { fieldKind: 'single_select', optionId: 'gpt-6-sol' },
    },
    operationInvocation: {
      invocationId: parseAgentOperationInvocationId('codex-conformance-compaction'),
      operationId: parseAgentOperationId('compact-context'),
      expectedRevision: 1,
      values: [],
    },
    generatedResourceId: parseAgentGeneratedResourceId(codexLocalId('resource', 'image-1')),
    createSessionId: parseAgentSessionId('codex-conformance-create'),
    resumeSessionId: parseAgentSessionId('codex-conformance-resume'),
    branchSessionId: parseAgentSessionId('codex-conformance-branch'),
    abortedSessionId: parseAgentSessionId('codex-conformance-aborted'),
    interruptionSessionId: parseAgentSessionId('codex-conformance-interruption'),
    turn: turn('codex-conformance-turn', 'Write parser tests.'),
    expectedFinalContent: [[{ streamKind: 'plan_text', chunkIndex: 0, text: 'Run the complete test suite.' }]],
    interruptionTurn: turn('codex-conformance-interruption-turn', 'Wait for approval.'),
    resolutionFor: accept,
    branchSource: (binding, turnId) => ({
      sessionId: parseAgentSessionId('codex-conformance-create'),
      binding,
      throughTurn: { turnId, historyAnchor: parseAgentProviderHistoryAnchor(scripted.threadTurns(binding.conversationId).at(-1)!) },
    }),
    structuredOutput: {
      sessionId: parseAgentSessionId('codex-conformance-structured'),
      plainSessionId: parseAgentSessionId('codex-conformance-plain'),
      schema: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'], additionalProperties: false },
      alternateSchema: {
        type: 'object', properties: { title: { type: 'string' }, count: { type: 'integer' } },
        required: ['title', 'count'], additionalProperties: false,
      },
      turns: [
        { turn: turn('codex-conformance-structured-1', 'Report the first title.'), expectedValue: { title: 'Parser tests' } },
        { turn: turn('codex-conformance-structured-2', 'Report the second title.'), expectedValue: { title: 'Lexer tests', count: 2 } },
      ],
      plainTurn: turn('codex-conformance-plain-turn', 'Summarize.'),
    },
  });

  assert.equal(report.providerKey, 'codex');
  for (const check of [
    'readiness', 'version_reporting_capability', 'authentication_state', 'authentication_flow', 'authentication_read_beside_login',
    'environment_instance', 'environment_session', 'instance_configuration', 'configuration', 'operations', 'collaboration',
    'generated_resources', 'turn_order', 'item_final_content', 'request_resolution', 'steering', 'interruption', 'structured_output',
    'structured_output_lifetime', 'resume_session', 'branch_session', 'idempotent_disposal',
  ]) assert.ok(report.checks.includes(check), `missing conformance check ${check}`);
});

test('materialized capabilities equal createCodexCapabilities for both credential routes', async (t) => {
  const { createAgentProviderRegistry } = await import('@agen-ai/agent-runtime');
  for (const [credentials, route] of [[undefined, 'harness-login'], [{ apiKey: 'sk-conformance' }, 'api-key']] as const) {
    const registry = await createAgentProviderRegistry({
      drivers: [createCodexProviderDriver({ spawn: createScriptedCodexSpawn().spawn })],
      definitions: [{
        providerKey: parseAgentProviderKey('codex'), instanceId: parseAgentInstanceId(`codex-${route}`),
        driverConfiguration: { binaryPath: CODEX_TEST_BINARY, ...(credentials === undefined ? {} : { credentials }) },
      }],
    });
    t.after(() => registry.dispose());
    const instance = registry.requireInstance(parseAgentInstanceId(`codex-${route}`));
    assert.deepEqual(instance.capabilities, createCodexCapabilities({ credentials: route }));
    assert.equal(instance.adapter.authentication.kind, route === 'api-key' ? 'unsupported' : 'supported');
  }
});
