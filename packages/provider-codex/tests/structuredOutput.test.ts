// ------------------------------------------------------------------------------------------------
//                structuredOutput.test.ts - Codex structured final selection and outcomes through the public driver - Dependencies: codexHarness, testing
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { AGENT_OUTPUT_RAW_JSON_BYTES_LIMIT, parseAgentTurnId, type AgentOutputSchema } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

import type { CodexAppServerInboundMessage, CodexJsonValue } from '../src/node/protocol.js';
import { createScriptedCodexProcess } from '../src/testing/index.js';
import { codexSessionInput, createCodexTestInstance } from './support/codexHarness.js';

// ------------------------------------------------------------------------------------------------
//                Fixtures
// ------------------------------------------------------------------------------------------------

const TITLE_SCHEMA: AgentOutputSchema = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  type: 'object',
  properties: { title: { type: 'string', minLength: 1, maxLength: 80 } },
  required: ['title'],
  additionalProperties: false,
};
const COUNT_SCHEMA: AgentOutputSchema = {
  type: 'object',
  properties: { count: { type: 'integer', minimum: 7, maximum: 7 } },
  required: ['count'],
  additionalProperties: false,
};
const THREAD_ID = 'structured-thread';

function item(
  turnId: string,
  text: CodexJsonValue,
  options: { phase?: string; type?: string; id?: string } = {},
): CodexAppServerInboundMessage {
  return { method: 'item/completed', params: { threadId: THREAD_ID, turnId, item: {
    id: options.id ?? 'final-item', type: options.type ?? 'agentMessage', phase: options.phase ?? 'final_answer', text,
  } } };
}

function started(turnId: string): CodexAppServerInboundMessage {
  return { method: 'turn/started', params: { threadId: THREAD_ID, turn: { id: turnId } } };
}

function completed(turnId: string, status = 'completed'): CodexAppServerInboundMessage {
  return { method: 'turn/completed', params: { threadId: THREAD_ID, turn: { id: turnId, status } } };
}

async function fixture(t: test.TestContext) {
  const codex = createScriptedCodexProcess([
    { id: 'agenai-codex-1', result: { version: '0.167.2' } },
    { id: 'agenai-codex-2', result: { config: {} } },
    { id: 'agenai-codex-3', result: { requirements: null } },
    { id: 'agenai-codex-4', result: { thread: { id: THREAD_ID } } },
  ]);
  const harness = await createCodexTestInstance({ processes: [codex] });
  t.after(() => harness.dispose());
  const session = await harness.adapter.createSession(codexSessionInput(harness, { sessionId: 'codex-structured-session' }));
  let sequence = 0;
  return {
    session,
    codex,
    async run(
      schema: AgentOutputSchema | undefined,
      messages: (nativeTurnId: string) => readonly CodexAppServerInboundMessage[],
      beforeStartResponse = false,
    ) {
      sequence++;
      const nativeTurnId = `native-structured-${sequence}`;
      const response = { id: `agenai-codex-${sequence + 4}`, result: { turn: { id: nativeTurnId } } };
      const notifications = messages(nativeTurnId);
      for (const message of beforeStartResponse ? [...notifications, response] : [response, ...notifications]) {
        codex.push(message);
      }
      return Array.fromAsync(session.startTurn({
        turnId: parseAgentTurnId(`structured-turn-${sequence}`),
        interactionMode: 'default',
        parts: [{ type: 'text', text: 'Generate the requested response.' }],
        ...(schema === undefined ? {} : { output: { kind: 'json_schema', schema } }),
      }).outputs);
    },
  };
}

function terminal(outputs: readonly AgentProviderOutput[]) {
  const output = outputs.find((entry) => entry.kind === 'event' && entry.event.type === 'turn.completed');
  assert.ok(output?.kind === 'event' && output.event.type === 'turn.completed');
  return output.event.payload;
}

// ------------------------------------------------------------------------------------------------
//                Final Selection
// ------------------------------------------------------------------------------------------------

test('Codex forwards each turn schema unchanged, selects only its completed final, and resets to ordinary output', async (t) => {
  const { run, codex } = await fixture(t);
  const title = await run(TITLE_SCHEMA, (turnId) => [
    started(turnId),
    item(turnId, '{"title":"Ignore commentary"}', { phase: 'commentary', id: 'commentary' }),
    { method: 'item/agentMessage/delta', params: { threadId: THREAD_ID, turnId, itemId: 'final-item', delta: '{"title":"Ignore delta"}' } },
    item(turnId, '{"title":"Invoice review"}'),
    completed(turnId),
  ]);
  assert.deepEqual(terminal(title).structuredOutput, { kind: 'json', value: { title: 'Invoice review' } });
  const count = await run(COUNT_SCHEMA, (turnId) => [started(turnId), item(turnId, '{"count":7}'), completed(turnId)]);
  assert.deepEqual(terminal(count).structuredOutput, { kind: 'json', value: { count: 7 } });
  const ordinary = await run(undefined, (turnId) => [started(turnId), item(turnId, 'PLAIN_SCHEMA_RESET'), completed(turnId)]);
  assert.deepEqual(terminal(ordinary).structuredOutput, { kind: 'not_requested' });
  const starts = codex.sentMessages.filter((message) => 'method' in message && message.method === 'turn/start');
  const { $schema: _dialect, ...admittedTitleSchema } = TITLE_SCHEMA;
  assert.deepEqual(starts.map((message) => 'params' in message ? message.params?.outputSchema : undefined),
    [admittedTitleSchema, COUNT_SCHEMA, undefined]);
  assert.equal(starts.length, 3);
});

test('Codex retains the authoritative item when notifications arrive before turn/start responds', async (t) => {
  const { run } = await fixture(t);
  const outputs = await run(TITLE_SCHEMA,
    (turnId) => [started(turnId), item(turnId, '{"title":"Buffered final"}'), completed(turnId)], true);
  assert.deepEqual(terminal(outputs).structuredOutput, { kind: 'json', value: { title: 'Buffered final' } });
});

test('Codex preserves startup warnings after the native start under the validated runtime sequence', async (t) => {
  const { run } = await fixture(t);
  const outputs = await run(TITLE_SCHEMA, (turnId) => [
    { method: 'configWarning', params: { summary: 'An optional native feature is disabled.' } },
    started(turnId),
    item(turnId, '{"title":"Ordered final"}'),
    completed(turnId),
  ], true);
  assert.deepEqual(outputs.flatMap((output) => output.kind === 'event' ? [output.event.type] : []),
    ['turn.started', 'runtime.warning', 'content.delta', 'item.completed', 'usage.observed', 'turn.completed']);
  assert.deepEqual(terminal(outputs).structuredOutput, { kind: 'json', value: { title: 'Ordered final' } });
});

test('Codex waits for the matching successful terminal before exposing a structured value', async (t) => {
  const { session, codex } = await fixture(t);
  const execution = session.startTurn({
    turnId: parseAgentTurnId('structured-delayed-turn'),
    interactionMode: 'default',
    parts: [{ type: 'text', text: 'Generate a title.' }],
    output: { kind: 'json_schema', schema: TITLE_SCHEMA },
  });
  codex.push({ id: 'agenai-codex-5', result: { turn: { id: 'delayed-native' } } });
  codex.push(started('delayed-native'));
  codex.push(item('delayed-native', '{"title":"Held final"}'));
  const reader = execution.outputs[Symbol.asyncIterator]();
  assert.equal((await reader.next()).value?.kind, 'event');
  const text = await reader.next();
  assert.ok(text.value?.kind === 'event' && text.value.event.type === 'content.delta');
  const first = await reader.next();
  assert.ok(first.value?.kind === 'event' && first.value.event.type === 'item.completed');
  let settled = false;
  const next = reader.next().then((result) => { settled = true; return result; });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(settled, false);
  codex.push(completed('foreign-turn'));
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(settled, false);
  codex.push(completed('delayed-native'));
  const remaining = [(await next).value!];
  for (let result = await reader.next(); !result.done; result = await reader.next()) remaining.push(result.value);
  assert.deepEqual(remaining.flatMap((output) => output.kind === 'event' ? [output.event.type] : []), ['usage.observed', 'turn.completed']);
  assert.deepEqual(terminal(remaining).structuredOutput, { kind: 'json', value: { title: 'Held final' } });
});

// ------------------------------------------------------------------------------------------------
//                Unavailable And Rejected Finals
// ------------------------------------------------------------------------------------------------

test('Codex reports bounded final-data failures without changing native execution success', async (t) => {
  for (const [name, text, reason] of [
    ['malformed JSON', 'prefix {"title":"not extracted"}', 'invalid_json'],
    ['malformed native text', null, 'invalid_json'],
    ['schema mismatch', '{"count":7}', 'schema_mismatch'],
    ['oversized raw text', ' '.repeat(AGENT_OUTPUT_RAW_JSON_BYTES_LIMIT + 1), 'output_limit_exceeded'],
  ] as const) {
    await t.test(name, async (caseContext) => {
      const { run } = await fixture(caseContext);
      const payload = terminal(await run(TITLE_SCHEMA, (turnId) => [started(turnId), item(turnId, text), completed(turnId)]));
      assert.equal(payload.outcome, 'completed');
      assert.equal(payload.structuredOutput.kind, 'unavailable');
      if (payload.structuredOutput.kind === 'unavailable') assert.equal(payload.structuredOutput.reason, reason);
    });
  }
});

test('Codex never promotes commentary, reasoning, deltas, turn snapshots, foreign or late finals', async (t) => {
  const { run, codex } = await fixture(t);
  const first = await run(TITLE_SCHEMA, (turnId) => [
    started(turnId),
    item(turnId, '{"title":"commentary"}', { phase: 'commentary' }),
    item(turnId, '{"title":"reasoning"}', { type: 'reasoning', id: 'reasoning' }),
    item('foreign-turn', '{"title":"foreign"}'),
    { method: 'turn/completed', params: {
      threadId: THREAD_ID,
      turn: { id: turnId, status: 'completed', items: [{ type: 'agentMessage', phase: 'final_answer', text: '{"title":"snapshot"}' }] },
    } },
  ]);
  assert.deepEqual(terminal(first).structuredOutput, { kind: 'unavailable', reason: 'missing_output' });
  codex.push(item('native-structured-1', '{"title":"late"}'));
  const second = await run(TITLE_SCHEMA, (turnId) => [started(turnId), completed(turnId)]);
  assert.deepEqual(terminal(second).structuredOutput, { kind: 'unavailable', reason: 'missing_output' });
});

test('Codex preserves failed and interrupted outcomes even after receiving a valid final', async (t) => {
  for (const [status, outcome, reason] of [
    ['failed', 'failed', 'provider_error'],
    ['interrupted', 'canceled', 'incomplete'],
  ] as const) {
    await t.test(status, async (caseContext) => {
      const { run } = await fixture(caseContext);
      const payload = terminal(await run(TITLE_SCHEMA, (turnId) => [
        started(turnId), item(turnId, '{"title":"Discarded"}'), completed(turnId, status),
      ]));
      assert.equal(payload.outcome, outcome);
      assert.deepEqual(payload.structuredOutput, { kind: 'unavailable', reason });
    });
  }
});

test('Codex rejects ambiguous duplicate authoritative finals without reporting structured success', async (t) => {
  const { run, codex } = await fixture(t);
  await assert.rejects(run(TITLE_SCHEMA, (turnId) => [
    started(turnId),
    item(turnId, '{"title":"first"}'),
    item(turnId, '{"title":"second"}', { id: 'second-final' }),
    completed(turnId),
  ]), /codex_structured_output_duplicate_final/u);
  assert.equal(codex.killed(), true);
});
