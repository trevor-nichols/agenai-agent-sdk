// ------------------------------------------------------------------------------------------------
//                structuredOutputLifecycle.test.ts - Codex structured turns across startup, versions, branches and steering - Dependencies: codexHarness, testing
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  parseAgentProviderConversationId,
  parseAgentProviderHistoryAnchor,
  parseAgentSessionId,
  parseAgentTurnId,
  type AgentOutputSchema,
} from '@agen-ai/agent-protocol';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

import type { CodexAppServerInboundMessage, CodexJsonValue } from '../src/node/protocol.js';
import { createScriptedCodexProcess } from '../src/testing/index.js';
import { codexSessionInput, createCodexTestInstance, type CodexTestInstanceInput } from './support/codexHarness.js';
import { waitUntil } from './support/providerExecutionReader.js';

// ------------------------------------------------------------------------------------------------
//                Fixtures
// ------------------------------------------------------------------------------------------------

const TITLE_SCHEMA: AgentOutputSchema = {
  type: 'object',
  properties: { title: { type: 'string', minLength: 1, maxLength: 80 } },
  required: ['title'],
  additionalProperties: false,
};
const THREAD_ID = 'structured-thread';
const TITLE_OUTPUT = { output: { kind: 'json_schema', schema: TITLE_SCHEMA } } as const;

function item(turnId: string, text: CodexJsonValue, phase = 'final_answer', id = 'final-item'): CodexAppServerInboundMessage {
  return { method: 'item/completed', params: { threadId: THREAD_ID, turnId, item: { id, type: 'agentMessage', phase, text } } };
}

function completed(turnId: string, status = 'completed'): CodexAppServerInboundMessage {
  return { method: 'turn/completed', params: { threadId: THREAD_ID, turn: { id: turnId, status } } };
}

function sessionProcess(initializedVersion: string | null = '0.167.2', thread: CodexAppServerInboundMessage = {
  id: 'agenai-codex-4', result: { thread: { id: THREAD_ID } },
}) {
  return createScriptedCodexProcess([
    { id: 'agenai-codex-1', result: initializedVersion === null ? {} : { userAgent: `codex_cli_rs/${initializedVersion} (test)` } },
    { id: 'agenai-codex-2', result: { config: {} } },
    { id: 'agenai-codex-3', result: { requirements: null } },
    thread,
  ]);
}

async function open(t: test.TestContext, input: CodexTestInstanceInput) {
  const harness = await createCodexTestInstance(input);
  t.after(() => harness.dispose());
  return harness;
}

function turn(turnId: string) {
  return { turnId: parseAgentTurnId(turnId), interactionMode: 'default', parts: [{ type: 'text', text: 'Generate a title.' }], ...TITLE_OUTPUT } as const;
}

function terminal(outputs: readonly AgentProviderOutput[]) {
  const output = outputs.find((entry) => entry.kind === 'event' && entry.event.type === 'turn.completed');
  assert.ok(output?.kind === 'event' && output.event.type === 'turn.completed');
  return output.event.payload;
}

const sent = (codex: ReturnType<typeof createScriptedCodexProcess>, method: string) =>
  codex.sentMessages.filter((message) => 'method' in message && message.method === method);

// ------------------------------------------------------------------------------------------------
//                Tests
// ------------------------------------------------------------------------------------------------

test('startup receipts admit earlier warnings, content and a terminal in arrival order', async (t) => {
  const turnId = 'native-structured-1';
  const warnings = Array.from({ length: 65 }, (_, index) => ({ method: 'configWarning', params: { summary: `Notice ${index}.` } }));
  const codex = sessionProcess();
  const harness = await open(t, { processes: [codex] });
  const session = await harness.adapter.createSession(codexSessionInput(harness));
  for (const message of [...warnings, item(turnId, '{"title":"Early"}'), completed(turnId)]) codex.push(message);
  codex.push({ id: 'agenai-codex-5', result: { turn: { id: turnId } } });
  const outputs = await Array.fromAsync(session.startTurn(turn('structured-turn-1')).outputs);
  const events = outputs.flatMap((output) => output.kind === 'event' ? [output.event] : []);
  assert.equal(events[0]?.type, 'turn.started');
  assert.deepEqual(events.flatMap((event) => event.type === 'runtime.warning' ? [event.payload.message] : []),
    warnings.map(({ params }) => params.summary));
  assert.equal(terminal(outputs).outcome, 'completed');
});

test('structured output settles credential prefixes in keys and values and preserves the completed turn', async (t) => {
  const secret = 'test-value-0000-structured-prefix-234567';
  const prefix = secret.slice(0, -1);
  for (const [position, key, value] of [['key', prefix, 'Title'], ['value', 'title', prefix]] as const) {
    await t.test(position, async (t) => {
      const codex = sessionProcess();
      const harness = await open(t, { processes: [codex], options: { extraSecretValues: [secret] } });
      const session = await harness.adapter.createSession(codexSessionInput(harness));
      const nativeTurn = 'native-structured-prefix';
      codex.push({ id: 'agenai-codex-5', result: { turn: { id: nativeTurn } } });
      codex.push(item(nativeTurn, JSON.stringify({ [key]: value })));
      codex.push(completed(nativeTurn));
      const schema: AgentOutputSchema = {
        ...TITLE_SCHEMA, required: [key], properties: { [key]: { type: 'string', enum: [value] } },
      };
      const outputs = await Array.fromAsync(session.startTurn({ ...turn('structured-prefix'), output: { kind: 'json_schema', schema } }).outputs);
      const result = terminal(outputs);
      assert.equal(result.outcome, 'completed');
      assert.equal(result.structuredOutput.kind, 'unavailable');
      if (result.structuredOutput.kind === 'unavailable') assert.equal(result.structuredOutput.reason, 'schema_mismatch');
      assert.equal(JSON.stringify(result.structuredOutput).includes(prefix), false);
    });
  }
});

test('Codex runs every reported native version, including newer and unreported ones', async (t) => {
  for (const initializedVersion of ['0.151.0', '0.167.2', '9.4.0', null]) {
    await t.test(initializedVersion ?? 'missing version', async (caseContext) => {
      const codex = sessionProcess(initializedVersion);
      const harness = await open(caseContext, { processes: [codex] });
      const session = await harness.adapter.createSession(codexSessionInput(harness));
      assert.equal(sent(codex, 'thread/start').length, 1);
      await session.close({ reason: 'other' });
    });
  }
});

test('Codex retains a failed native close after thread start fails for instance disposal', async (t) => {
  const codex = sessionProcess('0.167.2', { id: 'agenai-codex-4', error: { code: -32000, message: 'native thread start failed' } });
  let releases = 0;
  const harness = await createCodexTestInstance({ processes: [codex], options: { sessionHome: async () => ({
    path: join(tmpdir(), 'codex-structured-home'),
    async release() {
      releases += 1;
      if (releases === 1) throw new Error('temporary_native_close_failure');
    },
  }) } });
  t.after(() => harness.dispose().catch(() => undefined));
  await assert.rejects(async () => harness.adapter.createSession(codexSessionInput(harness)), (error: unknown) => {
    assert.ok(error instanceof AggregateError);
    assert.match(error.errors[0]?.message, /native thread start failed/u);
    assert.match(error.errors[1]?.message, /temporary_native_close_failure/u);
    return true;
  });
  assert.equal(releases, 1);
  assert.equal(codex.killed(), true);
  await harness.dispose();
  assert.equal(releases, 2);
});

test('Codex ordinary branches retain turn-scoped structured support for any native version', async (t) => {
  const source = { id: 'parent-thread', sessionId: 'native-history-session', forkedFromId: null,
    turns: [{ id: 'source-native-turn', status: 'completed' }] };
  const child = { ...source, id: THREAD_ID, sessionId: THREAD_ID, forkedFromId: source.id };
  for (const initializedVersion of ['0.167.2', '9.4.0']) {
    await t.test(initializedVersion, async (caseContext) => {
      const codex = createScriptedCodexProcess([
        { id: 'agenai-codex-1', result: { userAgent: `codex_cli_rs/${initializedVersion} (test)` } },
        { id: 'agenai-codex-2', result: { config: {} } },
        { id: 'agenai-codex-3', result: { requirements: null } },
        { id: 'agenai-codex-4', result: { thread: source } },
        { id: 'agenai-codex-5', result: { thread: child } },
        { id: 'agenai-codex-6', result: { thread: source } },
        { id: 'agenai-codex-7', result: { thread: child } },
      ]);
      const harness = await open(caseContext, { processes: [codex] });
      const { branching } = harness.adapter;
      assert.equal(branching.kind, 'through_turn');
      if (branching.kind !== 'through_turn') return;
      const session = await branching.branchSession({ ...codexSessionInput(harness), source: {
        sessionId: parseAgentSessionId('parent-session'),
        binding: { conversationId: parseAgentProviderConversationId(source.id) },
        throughTurn: { turnId: parseAgentTurnId('parent-turn'), historyAnchor: parseAgentProviderHistoryAnchor('source-native-turn') },
      } });
      codex.push({ id: 'agenai-codex-8', result: { turn: { id: 'child-next-turn' } } });
      codex.push({ method: 'turn/started', params: { threadId: THREAD_ID, turn: { id: 'child-next-turn' } } });
      codex.push(item('child-next-turn', '{"title":"New child result"}'));
      codex.push(completed('child-next-turn'));
      const outputs = await Array.fromAsync(session.startTurn(turn('child-next-canonical')).outputs);
      assert.deepEqual(terminal(outputs).structuredOutput, { kind: 'json', value: { title: 'New child result' } });
      const [start] = sent(codex, 'turn/start');
      assert.ok(start && 'params' in start);
      assert.deepEqual(start.params?.outputSchema, TITLE_SCHEMA);
      await session.close({ reason: 'other' });
    });
  }
});

test('Codex steering cannot replace the active structured contract or dispatch another turn', async (t) => {
  const codex = sessionProcess();
  const harness = await open(t, { processes: [codex] });
  const session = await harness.adapter.createSession(codexSessionInput(harness));
  const turnId = parseAgentTurnId('structured-steering-turn');
  const execution = session.startTurn(turn(turnId));
  codex.push({ id: 'agenai-codex-5', result: { turn: { id: 'steering-native' } } });
  codex.push({ method: 'turn/started', params: { threadId: THREAD_ID, turn: { id: 'steering-native' } } });
  codex.push(item('steering-native', 'Working', 'commentary', 'commentary'));
  const reader = execution.outputs[Symbol.asyncIterator]();
  await reader.next();
  assert.equal(session.steering.kind, 'supported');
  if (session.steering.kind !== 'supported') return;
  codex.push({ id: 'agenai-codex-6', result: { turnId: 'steering-native' } });
  const steering = session.steering.steerTurn({ turnId, parts: [{ type: 'text', text: 'Use a shorter title.' }] });
  await waitUntil(() => sent(codex, 'turn/steer').length === 1, 'the steer to reach Codex');
  const [steer] = sent(codex, 'turn/steer');
  assert.ok(steer && 'params' in steer);
  // Codex records steered input in the running turn as a user message carrying the steer's client id.
  codex.push({ method: 'item/completed', params: { threadId: THREAD_ID, turnId: 'steering-native', item: {
    type: 'userMessage', id: 'steered-input', content: steer.params?.input ?? [], clientId: steer.params?.clientUserMessageId ?? null,
  } } });
  assert.deepEqual(await steering, { status: 'delivered' });
  assert.equal(Object.hasOwn(steer.params ?? {}, 'outputSchema'), false);
  assert.equal(sent(codex, 'turn/start').length, 1);
  codex.push(item('steering-native', '{"title":"Short title"}'));
  codex.push(completed('steering-native'));
  const outputs: AgentProviderOutput[] = [];
  for (let result = await reader.next(); !result.done; result = await reader.next()) outputs.push(result.value);
  assert.deepEqual(terminal(outputs).structuredOutput, { kind: 'json', value: { title: 'Short title' } });
});
