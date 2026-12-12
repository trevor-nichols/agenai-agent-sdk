// ------------------------------------------------------------------------------------------------
//                conformance.test.ts - The runtime's provider conformance, spawned and attached
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { parseAgentOperationId, parseAgentOperationInvocationId, parseAgentProviderHistoryAnchor, parseAgentSessionId, parseAgentTurnId,
  type AgentRequest, type AgentSessionBinding } from '@agen-ai/agent-protocol';
import { runAgentProviderConformance, type AgentProviderConformanceScenario } from '@agen-ai/agent-runtime/testing';

import { createOpenCodeCapabilities, OPENCODE_PROVIDER_KEY } from '../src/index.js';
import {
  openCodeRecordingPath,
  readOpenCodeRecording,
  startScriptedOpenCodeServer,
  type OpenCodeRecordedEvent,
  writeScriptedOpenCodeExecutable,
  type OpenCodeScriptedScenario,
} from '../src/testing/index.js';
import { OPENCODE_TEST_INSTANCE, OPENCODE_TEST_KEY, OPENCODE_TEST_SESSION, openCodeResumableSession, openCodeSelectedConfiguration,
  openCodeSyntheticTurn, openCodeTurn } from './support/harness.js';
import { openCodeTestDriver } from './support/openCodeDriver.js';

const sessionID = OPENCODE_TEST_SESSION;

/** OpenCode's recorded integrations reduced to one browser and one device-code login, so each declared flow names one. */
function integrations() {
  const recorded = JSON.parse(readFileSync(openCodeRecordingPath('catalogs'), 'utf8')).integrations;
  return { ...recorded, data: recorded.data.map((entry: { id: string; methods: { type: string; id?: string }[] }) => ({ ...entry,
    methods: entry.methods.filter((method) => method.type !== 'oauth' || method.id === 'chatgpt-browser' || entry.id === 'opencode') })) };
}

/** The recorded turn's prompt, the history anchor a branch through it names. */
const TURN_PROMPT = (JSON.parse(readFileSync(openCodeRecordingPath('todos-mcp-question-subagent'), 'utf8')).events as { event: { type: string;
  data: { sessionID?: string; inboxID?: string } } }[]).map(({ event }) => event)
  .find((event) => event.type === 'session.inbox.enqueued' && event.data.sessionID === sessionID)?.data.inboxID ?? '';

/** The recorded turn with OpenCode taking the conformance steer into its execution right after delivering the turn's prompt. */
function steeredAfterPrompt(events: readonly OpenCodeRecordedEvent[]): readonly OpenCodeRecordedEvent[] {
  const at = events.findIndex(({ event }) => event?.type === 'session.inbox.delivered' && event.data.sessionID === sessionID) + 1;
  return [...events.slice(0, at),
    { gate: 'steer', event: { type: 'session.inbox.enqueued', data: { sessionID, inboxID: 'msg_peer_steer', item: { type: 'user' } } } },
    { event: { type: 'session.inbox.delivered', data: { sessionID, inboxID: 'msg_peer_steer' } } }, ...events.slice(at)];
}

/**
 * A compaction, the recorded todos, question and subagent turn (taking the steer), the model transition's three turns, then
 * a turn OpenCode interrupts when asked. Prompts resolve their stored variant as OpenCode does (`resolveVariants`).
 */
const SCENARIO: OpenCodeScriptedScenario = {
  persistReplay: true, steered: true, integrations: integrations(), sessions: openCodeResumableSession(), resolveVariants: true,
  messages: { [sessionID]: [{ id: TURN_PROMPT, type: 'user' }] },
  events: ['compaction', steeredAfterPrompt(readOpenCodeRecording('todos-mcp-question-subagent')),
    ...[1, 2, 3].map((step) => openCodeSyntheticTurn([], `msg_conformance_transition${step}`)), [
      { gate: 'prompt', event: { type: 'session.inbox.enqueued', data: { inboxID: 'msg_conformance_interrupt', sessionID, item: { type: 'user' } } } },
      { event: { type: 'session.execution.started', data: { sessionID } } },
      { event: { type: 'session.inbox.delivered', data: { sessionID, inboxID: 'msg_conformance_interrupt' } } },
      { gate: 'interrupt', event: { type: 'session.execution.interrupted', data: { sessionID } } },
    ]],
};

const TRANSITION = parseAgentSessionId('conformance-transition');

/**
 * MS002's model switch: Terra lists none, Sol does not (the recorded catalogs). Each model write the scripted OpenCode
 * logged for the binding's session is one record, at its index in the raw log.
 */
function modelTransition(requests: Requests, positions: number[]): AgentProviderConformanceScenario['modelTransition'] {
  const readRecords = (binding: AgentSessionBinding) => requests().flatMap((entry, logPosition) => (entry.kind === 'request' && entry.method === 'POST'
    && entry.path === `/api/session/${encodeURIComponent(binding.conversationId)}/model`
    ? [{ sessionId: TRANSITION, logPosition, model: `${entry.body.model.providerID}/${entry.body.model.id}`,
      ...(entry.body.model.variant === undefined ? {} : { value: entry.body.model.variant as string }) }] : []));
  const readPosition = () => {
    positions.push(requests().length);
    return positions.at(-1)!;
  };
  return {
    sessionId: TRANSITION,
    turns: [openCodeTurn('On Terra with none', 'conformance-transition-1'), openCodeTurn('On Sol', 'conformance-transition-2'),
      openCodeTurn('Back on Terra', 'conformance-transition-3')],
    fixture: { modelKey: 'model', dependentKey: 'variant', a: { model: 'openai/gpt-6.1-terra', value: 'none' }, b: { model: 'openai/gpt-6.1-sol' },
      settlement: 'completed', warningCode: 'opencode_variant_not_sent', nativeTrace: { readPosition, readRecords } },
  };
}

type Requests = () => readonly Readonly<Record<string, any>>[];
/** The model writes in the transition's switch to Sol: from the trace's position after its first turn to the one after its second. */
const switchWrites = (requests: Requests, positions: readonly number[]) => requests().slice(positions[1], positions[2])
  .filter((entry) => entry.kind === 'request' && entry.method === 'POST' && String(entry.path).endsWith('/model')).map((entry) => entry.body.model);
const SOL_DEFAULT = { providerID: 'openai', id: 'gpt-6.1-sol', variant: 'default' };

function scenarioFor(root: string, driverConfiguration: Readonly<Record<string, unknown>>, requests: Requests,
  positions: number[]): AgentProviderConformanceScenario {
  return {
    modelTransition: modelTransition(requests, positions),
    driver: openCodeTestDriver({ limits: { serverStartTimeoutMs: 10_000, loginPollIntervalMs: 20 } }),
    definition: { providerKey: OPENCODE_PROVIDER_KEY, instanceId: OPENCODE_TEST_INSTANCE, driverConfiguration },
    workingDirectory: join(root, 'workspace'),
    configuration: openCodeSelectedConfiguration(),
    authenticationFlows: ['device_code', 'browser'],
    configurationSelection: { key: 'agent', expectedCatalogRevision: 1, expectedFieldRevision: 1, value: { fieldKind: 'single_select', optionId: 'build' } },
    operationInvocation: { invocationId: parseAgentOperationInvocationId('conformance-compact'), operationId: parseAgentOperationId('compact-session'),
      expectedRevision: 1, values: [] },
    createSessionId: parseAgentSessionId('conformance-create'),
    resumeSessionId: parseAgentSessionId('conformance-resume'),
    branchSessionId: parseAgentSessionId('conformance-branch'),
    branchSource: (binding, turnId) => ({ sessionId: parseAgentSessionId('conformance-create'), binding,
      throughTurn: { turnId, historyAnchor: parseAgentProviderHistoryAnchor(TURN_PROMPT) } }),
    abortedSessionId: parseAgentSessionId('conformance-aborted'),
    interruptionSessionId: parseAgentSessionId('conformance-interruption'),
    turn: openCodeTurn('Plan, ask and delegate', 'conformance-turn'),
    interruptionTurn: { ...openCodeTurn('Wait for an interrupt'), turnId: parseAgentTurnId('conformance-interruption-turn') },
    resolutionFor: (request: AgentRequest) => (request.requestKind === 'approval'
      ? { requestKind: 'approval', requestId: request.requestId, disposition: 'selected', optionId: 'once' as never }
      : { requestKind: 'elicitation', requestId: request.requestId, disposition: 'canceled' }),
  };
}

function temporaryRoot(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agen-ai-opencode-conformance-')));
  for (const name of ['bin', 'workspace', 'home', 'server']) mkdirSync(join(root, name), { mode: 0o700 });
  return root;
}

const EXPECTED = ['duplicate_instance', 'readiness', 'authentication_flow', 'authentication_read_beside_login', 'create_session', 'configuration',
  'operations', 'collaboration', 'request_resolution', 'steering', 'model_transition', 'interruption', 'resume_session', 'branch_session',
  'idempotent_disposal'];

test('a spawned OpenCode passes the runtime\'s provider conformance with exactly the declared capabilities', { timeout: 60_000 }, async () => {
  const root = temporaryRoot();
  try {
    const scripted = writeScriptedOpenCodeExecutable({ directory: join(root, 'bin'), scenario: SCENARIO });
    const positions: number[] = [];
    const scenario = scenarioFor(root, { binaryPath: scripted.binaryPath, credentials: { providerEnv: { OPENAI_API_KEY: OPENCODE_TEST_KEY } },
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: join(root, 'home') } }, scripted.requests, positions);
    const report = await runAgentProviderConformance(scenario);
    assert.deepEqual(EXPECTED.filter((check) => !report.checks.includes(check)), []);
    assert.deepEqual(switchWrites(scripted.requests, positions), [SOL_DEFAULT], 'the switch wrote Sol with OpenCode\'s default variant');
    const instance = await scenario.driver.materialize(scenario.definition);
    try { assert.deepEqual(instance.capabilities, createOpenCodeCapabilities()); } finally { await instance.dispose(); }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('an attached OpenCode passes the runtime\'s provider conformance with exactly the declared capabilities', { timeout: 60_000 }, async () => {
  const root = temporaryRoot();
  const server = await startScriptedOpenCodeServer({ directory: join(root, 'server'), cwd: join(root, 'workspace'),
    scenario: { ...SCENARIO, persistReplay: false }, password: 'conformance-password' });
  try {
    const positions: number[] = [];
    const scenario = scenarioFor(root, { server: { kind: 'attach', url: server.url, password: 'conformance-password' } }, server.requests, positions);
    const report = await runAgentProviderConformance(scenario);
    assert.deepEqual(EXPECTED.filter((check) => !report.checks.includes(check)), []);
    assert.deepEqual(switchWrites(server.requests, positions), [SOL_DEFAULT], 'the switch wrote Sol with OpenCode\'s default variant');
    assert.deepEqual(server.requests().filter((entry) => entry.kind === 'launch').length, 1, 'nothing but the application\'s own server ran');
    const instance = await scenario.driver.materialize(scenario.definition);
    try { assert.deepEqual(instance.capabilities, createOpenCodeCapabilities()); } finally { await instance.dispose(); }
  } finally {
    await server.stop();
    rmSync(root, { recursive: true, force: true });
  }
});
