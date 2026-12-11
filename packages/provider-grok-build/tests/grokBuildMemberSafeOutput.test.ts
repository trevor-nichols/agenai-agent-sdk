// ------------------------------------------------------------------------------------------------
//                grokBuildMemberSafeOutput.test.ts - Grok's MCP items, paths, resumed choices, prompt aliases and questions
// ------------------------------------------------------------------------------------------------

import { createRedactingDisplayPolicy } from '@agen-ai/provider-kit/node';

import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';

import type { AgentEvent, AgentRequest, AgentRequestResolution } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput, AgentProviderTurnExecution } from '@agen-ai/agent-runtime';

import { grokBuildModelState } from '../src/node/effectiveSettings.js';
import { createGrokBuildAdapterHarness, GROK_BUILD_TEST_THREAD_ID, grokBuildTurnCommand } from './support/grokBuildAdapterTestHarness.js';
import { GROK_BUILD_RECORDED_INITIALIZE, type GrokBuildPeerMessage, type GrokBuildPeerTurn } from '@agen-ai/provider-grok-build/testing';

const XAI_KEY = 'xai-Q1w2E3r4T5y6U7i8';
const USER_INFO_URL = 'https://deploy:hunter2-pass@models.example.com/grok';
const sessionId = GROK_BUILD_TEST_THREAD_ID;
const done = (turn: GrokBuildPeerTurn) => ({ stopReason: 'end_turn', _meta: { promptId: turn.promptId } });

async function drain(execution: AgentProviderTurnExecution, answer: (request: AgentRequest) => AgentRequestResolution | null) {
  const events: AgentEvent[] = [];
  for await (const output of execution.outputs as AsyncIterable<AgentProviderOutput>) {
    if (output.kind !== 'event') continue;
    events.push(output.event);
    if (output.event.type !== 'request.opened') continue;
    const resolution = answer(output.event.payload.request);
    if (resolution) void execution.resolveRequest({ resolution });
  }
  return events;
}

const opened = (events: readonly AgentEvent[]) => events.flatMap((event) => event.type === 'request.opened' ? [event.payload.request] : []);
const select = (request: AgentRequest, optionId: string): AgentRequestResolution =>
  ({ requestKind: 'approval', requestId: request.requestId, disposition: 'selected', optionId: optionId as never });
const choose = (request: AgentRequest, value: string): AgentRequestResolution => ({
  requestKind: 'elicitation', requestId: request.requestId, disposition: 'answered',
  answers: request.requestKind === 'elicitation' ? request.fields.map((field) => ({ fieldId: field.fieldId, kind: 'single_select' as const, value })) : [],
});

test('Grok\'s namespace names its own tools or an MCP server, and a credential in a server name never reaches the member', async () => {
  const password = `hunter2-${'p'.repeat(140)}`;
  const mcp = (serverName: string, toolName = 'query') => ({ itemKind: 'mcp_tool_call', details: { serverName, toolName } });
  type NamespaceCase = { start: Record<string, string>; update?: Record<string, string>; expected: object };
  const named = (namespace: string, expected: object): NamespaceCase => ({ start: { namespace }, expected });
  const cases: NamespaceCase[] = [
    named(`mcp_${XAI_KEY}`, mcp('[REDACTED]')),
    named(`  mcp_${XAI_KEY}`, mcp('[REDACTED]')),
    named(`mcp__${XAI_KEY}`, mcp('[REDACTED]')),
    named(`mcp_https://deploy:${password}@models.example.com`, mcp('[REDACTED]')),
    named(`\tmcp:https://deploy:${password}@models.example.com`, mcp('[REDACTED]')),
    named('mcp_grok_build', mcp('grok_build')),
    named(' mcp_github ', mcp('github')),
    named('grok_build', { itemKind: 'dynamic_tool_call', details: { toolName: 'query' } }),
    // An MCP server's tool keeps its server whatever Grok's own tools are called or what kind it reports.
    { start: { namespace: 'mcp_grok_build', name: 'web_search' }, expected: mcp('grok_build', 'web_search') },
    { start: { namespace: 'mcp:grok_build', kind: 'execute' }, expected: mcp('grok_build') },
    // A later update that names no server, by omitting the namespace or sending only Grok's prefix, keeps it.
    { start: { namespace: 'mcp_github' }, update: { name: 'get_reference' }, expected: mcp('github', 'get_reference') },
    { start: { namespace: 'mcp_github' }, update: { namespace: 'mcp_', name: 'get_reference' }, expected: mcp('github', 'get_reference') },
  ];
  const harness = createGrokBuildAdapterHarness('scripted', [], [], { provider: { displayPolicy: createRedactingDisplayPolicy() },
    script: {
      async onPrompt(turn) {
        for (const [index, { start, update }] of cases.entries()) {
          const toolCallId = `call-${index}`;
          const tool = { 'x.ai/tool': { version: 1, name: 'query', kind: 'other', label: 'Query', ...start } };
          turn.notify('session/update', { sessionId, update: { sessionUpdate: 'tool_call', toolCallId, title: 'query', status: 'pending', _meta: tool } });
          turn.notify('session/update', { sessionId, update: {
            sessionUpdate: 'tool_call_update', toolCallId, status: 'completed', ...(update ? { _meta: { 'x.ai/tool': { version: 1, ...update } } } : {}),
          } });
        }
        return done(turn);
      },
    },
  });
  try {
    const events = await drain(await harness.startTurn(grokBuildTurnCommand()), () => null);
    assert.equal(JSON.stringify(events).includes(XAI_KEY), false);
    assert.equal(JSON.stringify(events).includes('hunter2-'), false);
    assert.deepEqual(events.flatMap((event) => event.type === 'item.completed'
      ? [{ itemKind: event.payload.itemKind, details: 'details' in event.payload ? event.payload.details : undefined }] : []),
    cases.map(({ expected }) => expected));
  } finally {
    await harness.cleanup();
  }
});

test('Grok preserves Unicode-distinct and literal-backslash POSIX paths, in code-point order', async () => {
  const paths = ['caf\u00e9.txt', 'cafe\u0301.txt', 'nested\\name', 'nested/name'];
  const ordered = ['cafe\u0301.txt', 'caf\u00e9.txt', 'nested/name', 'nested\\name'];
  const harness = createGrokBuildAdapterHarness('scripted', [], [], { provider: { displayPolicy: createRedactingDisplayPolicy() },
    script: {
      async onPrompt(turn) {
        const tool = { 'x.ai/tool': { version: 1, name: 'search_replace', kind: 'edit', namespace: 'grok_build', label: 'Edit' } };
        const content = paths.map((path) => ({ type: 'diff', path: join(harness.workspaceRoot, path), oldText: 'before', newText: 'after' }));
        turn.notify('session/update', { sessionId, update: { sessionUpdate: 'tool_call', toolCallId: 'call-edit', title: 'search_replace', status: 'pending', _meta: tool } });
        turn.notify('session/update', { sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: 'call-edit', status: 'completed', content } });
        return done(turn);
      },
    },
  });
  try {
    const events = await drain(await harness.startTurn(grokBuildTurnCommand()), () => null);
    assert.equal(events.at(-1)?.type, 'turn.completed');
    assert.deepEqual(events.flatMap((event) => event.type === 'item.completed' && event.payload.itemKind === 'file_change'
      ? [event.payload.details] : []), [{ changes: ordered.map((path) => ({ path, changeKind: 'modified' })) }]);
  } finally {
    await harness.cleanup();
  }
});

test('a resumed session\'s credential-bearing choice is offered under an alias that keeps it, and Grok receives its own id', async () => {
  const recordedModelState = (GROK_BUILD_RECORDED_INITIALIZE().initialize as { _meta: { modelState: unknown } })._meta.modelState;
  const harness = createGrokBuildAdapterHarness('scripted', [], [], { provider: { displayPolicy: createRedactingDisplayPolicy() },
    effectiveSettings: { ...grokBuildModelState(recordedModelState), permissionModes: ['default', 'auto'] },
    configuration: {
      kind: 'selected', revision: 'grok-configuration-6' as never, catalogRevision: 1,
      selections: [{ key: 'model', fieldRevision: 1, value: { fieldKind: 'single_select', optionId: USER_INFO_URL } }],
    },
    script: { sessionLoad: { models: { currentModelId: 'grok-4.7', availableModels: [] } } },
  });
  const sent = () => harness.peer.received.filter((message) => message.method === 'session/set_config_option')
    .map((message) => (message.params as { value?: string }).value);
  try {
    const { configuration } = await harness.openSession();
    assert.equal(configuration.kind, 'selectable');
    if (configuration.kind !== 'selectable') return;
    const model = async () => {
      const catalog = await configuration.listConfiguration();
      assert.equal(JSON.stringify(catalog).includes('hunter2-pass'), false);
      const field = catalog.fields.find((candidate) => candidate.key === 'model');
      assert.ok(field?.fieldKind === 'single_select');
      return { current: field.currentValue, choice: field.options.find((option) => option.optionId === field.currentValue) };
    };
    assert.deepEqual(await model(), { current: 'grok-session-choice', choice: {
      optionId: 'grok-session-choice', label: 'Current choice ([redacted-url])',
        description: "The session's current choice, whose id the provider does not show; choosing it keeps it.",
    } });
    assert.deepEqual(sent(), [USER_INFO_URL]);
    const result = await configuration.applyConfigurationSelection({ selection: {
      key: 'model', expectedCatalogRevision: 1, expectedFieldRevision: 1, value: { fieldKind: 'single_select', optionId: 'grok-session-choice' },
    } });
    assert.equal(result.status, 'completed');
    assert.deepEqual(sent(), [USER_INFO_URL]);
    assert.equal((await model()).current, 'grok-session-choice');
  } finally {
    await harness.cleanup();
  }
});

test('a hidden prompt option is offered under an alias no other Grok option uses, and each answer is Grok\'s own id', async () => {
  const answers: GrokBuildPeerMessage[] = [];
  const harness = createGrokBuildAdapterHarness('scripted', [], [], { provider: { displayPolicy: createRedactingDisplayPolicy() },
    script: {
      async onPrompt(turn) {
        for (const toolCallId of ['call-first', 'call-second']) {
          const toolCall = { toolCallId, kind: 'edit', title: `Edit ${toolCallId}`, _meta: { 'x.ai/requestingSessionId': sessionId } };
          answers.push(await turn.request('session/request_permission', { sessionId, toolCall, options: [
            { optionId: XAI_KEY, name: 'Always allow', kind: 'allow_always' },
            { optionId: 'option-1', name: 'Yes', kind: 'allow_once' },
            { optionId: 'reject-once', name: 'No', kind: 'reject_once' },
          ] }));
        }
        return done(turn);
      },
    },
  });
  try {
    let prompts = 0;
    const events = await drain(await harness.startTurn(grokBuildTurnCommand()), (request) => {
      prompts += 1;
      return select(request, prompts === 1 ? 'option-2' : 'option-1');
    });
    assert.equal(JSON.stringify(events).includes(XAI_KEY), false);
    assert.deepEqual(opened(events).map((request) => request.requestKind === 'approval'
      ? request.options.map((option) => [option.optionId, option.label]) : []), Array.from({ length: 2 }, () => [
      ['option-2', 'Always allow'], ['option-1', 'Yes'], ['reject-once', 'No'],
    ]));
    assert.deepEqual(answers.map((answer) => answer.result), [
      { outcome: { outcome: 'selected', optionId: XAI_KEY } },
      { outcome: { outcome: 'selected', optionId: 'option-1' } },
    ]);
  } finally {
    await harness.cleanup();
  }
});

test('Grok\'s punctuation-only choices are asked as they are, and questions ACP cannot key every answer by get Grok\'s cancel', { timeout: 10_000 }, async () => {
  const answers: GrokBuildPeerMessage[] = [];
  const question = (text: string, labels: readonly string[]) => ({ question: text, multiSelect: false, options: labels.map((label) => ({ label })) });
  const ask = (turn: GrokBuildPeerTurn, toolCallId: string, questions: ReturnType<typeof question>[]) =>
    turn.request('_x.ai/ask_user_question', { sessionId, toolCallId, mode: 'default', questions });
  const harness = createGrokBuildAdapterHarness('scripted', [], [], { provider: { displayPolicy: createRedactingDisplayPolicy() },
    script: {
      async onPrompt(turn) {
        answers.push(
          await ask(turn, 'call-dots', [question('?', ['.', '..'])]),
          await ask(turn, 'call-proto', [question('__proto__', ['Yes', 'No'])]),
          await ask(turn, 'call-constructor', [question('constructor', ['Yes', 'No'])]),
          await ask(turn, 'call-twice', [question('Which mirror?', ['Primary', 'None']), question('Which mirror?', ['East', 'West'])]),
          await ask(turn, 'call-plain', [question('Which mirror?', ['Primary', 'None'])]),
        );
        return done(turn);
      },
    },
  });
  try {
    const events = await drain(await harness.startTurn(grokBuildTurnCommand()), (request) => {
      assert.ok(request.prompt === '?' || request.prompt === 'Which mirror?', 'Grok published a question it cannot key');
      assert.equal(request.requestKind === 'elicitation' && request.fields.length, 1);
      return choose(request, 'option-2');
    });
    assert.deepEqual(opened(events).map((request) => request.requestKind === 'elicitation'
      ? [request.prompt, request.fields.flatMap((field) => 'options' in field ? field.options.map((option) => option.label) : [])] : []), [
      ['?', ['.', '..']],
      ['Which mirror?', ['Primary', 'None']],
    ]);
    assert.deepEqual(answers.map((answer) => answer.result ?? answer.error), [
      { outcome: 'accepted', answers: { '?': ['..'] } },
      { outcome: 'cancelled' },
      { outcome: 'cancelled' },
      { outcome: 'cancelled' },
      { outcome: 'accepted', answers: { 'Which mirror?': ['None'] } },
    ]);
  } finally {
    await harness.cleanup();
  }
});
