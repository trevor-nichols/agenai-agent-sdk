// ------------------------------------------------------------------------------------------------
//                controlledStructured.test.ts - One private schema, native Claude query and final value
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import { parseAgentTurnId, type AgentStructuredOutputRequest } from '@agen-ai/agent-protocol';
import type { AgentProviderTurnExecution } from '@agen-ai/agent-runtime';

import { parseClaudeCodeControlReceipt } from '../src/controlReceipt.js';
import type { ClaudeCodeControlledProviderOptions } from '../src/node/controls/index.js';
import { createClaudeCodeCredentialGuard, withClaudeCodeCredentials } from '../src/node/credentials.js';
import { claudeCodeDeclaredSecret } from '../src/node/credentialVariables.js';
import { controlledClaudeCodeStructuredOutput } from '../src/node/mapping/structuredOutput.js';
import { fixture, model, sessionId, sourcePolicy } from './support/controlledSources.js';
import { result } from './support/planPeer.js';
import { controlsIn, PEER_SESSION, peerUuid, readTraffic, until, userFramesIn, type ScriptedClaudeCodePeerStep } from './support/realPeer.js';

function request(description = 'private-schema title') {
  return { kind: 'json_schema', schema: {
    type: 'object', properties: { title: { type: 'string', description } }, required: ['title'], additionalProperties: false,
  } } satisfies AgentStructuredOutputRequest;
}

const value = { title: 'private-value' };
const task = { turnId: parseAgentTurnId('structured-task'), parts: [{ type: 'text', text: 'One Task' }], interactionMode: 'default' } as const;
const complete = { ...result('prompt', 1), stop_reason: 'end_turn', structured_output: value };

async function prepare(t: TestContext, steps: ScriptedClaudeCodePeerStep[], login = false, ordinary = false) {
  let approval: ReturnType<ClaudeCodeControlledProviderOptions['readApproval']> = null;
  const f = await fixture(t, { login, steps, options: { readApproval: () => approval, extraSecretValues: ['withheld-value'] } });
  const capability = f.instance.capabilities.turns.structuredOutput;
  assert.equal(capability.kind, 'supported');
  assert.equal(capability.scope, 'session');
  const discovery = await f.discover();
  assert.equal(discovery.kind, 'available');
  const original = request();
  const prepared = f.controlled.prepare({
    discovery, sessionId, selection: { ...sourcePolicy, model: model.value }, expiresAtMs: Date.now() + 60_000,
    ...(!ordinary && { output: original }),
  });
  assert.equal(prepared.kind, 'ready', JSON.stringify(prepared));
  const { launch } = prepared;
  approval = launch.approval;
  original.schema.properties.title.description = 'changed';
  const output = launch.readOutput?.();
  if (ordinary) {
    assert.equal(output, undefined);
    assert.equal('structuredOutput' in launch.proposal, false);
  } else {
    assert.deepEqual(output, request());
    assert.ok(Object.isFrozen(output) && Object.isFrozen(output.schema.properties.title));
    assert.equal(launch.proposal.structuredOutput, 'session');
  }
  assert.doesNotMatch(JSON.stringify(launch), /private-schema/u);
  const opening = { sessionId, workingDirectory: f.workingDirectory, configuration: launch.sessionConfiguration, onBindingCreated() {} };
  return {
    ...f, launch, opening,
    open: () => f.instance.adapter.createSession({ ...opening, ...(output && { output }) }),
    launches: () => readTraffic<{ argv: string[] }>(f.executable.log),
    traffic: () => readTraffic(f.executable.traffic),
    receipt() {
      const receipt = parseClaudeCodeControlReceipt(launch.receipt());
      assert.doesNotMatch(JSON.stringify(receipt), /private-schema|private-value|unexpected-key|withheld-value|One Task/u);
      return receipt;
    },
  };
}

async function terminal(execution: AgentProviderTurnExecution) {
  const outputs = await Array.fromAsync(execution.outputs);
  const events = outputs.flatMap(output => output.kind === 'event' && output.event.type === 'turn.completed' ? [output.event.payload] : []);
  assert.equal(events.length, 1);
  return events[0]!;
}

async function run(t: TestContext, frame: object, before: readonly object[] = []) {
  const steps = [{ awaitUser: 'prompt' }, ...before.map(write => ({ write })), { write: frame }];
  const f = await prepare(t, steps);
  const session = await f.open();
  const payload = await terminal(session.startTurn(task));
  await session.close({ reason: 'shutdown' });
  await f.dispose();
  const receipt = f.receipt();
  assert.deepEqual([receipt.send, receipt.terminal, receipt.cleanup], ['settled', payload.outcome, 'confirmed']);
  assert.equal(userFramesIn(await f.traffic()).length, 1);
  assert.equal((await f.launches()).length, 2);
  return payload;
}

test('both Claude funding routes send only the approved session schema and one unchanged prompt', async t => {
  for (const login of [false, true]) {
    const f = await prepare(t, [{ awaitUser: 'prompt' }, { write: complete }], login);
    const session = await f.open();
    const payload = await terminal(session.startTurn(task));
    assert.equal(payload.outcome, 'completed');
    assert.deepEqual(payload.structuredOutput, { kind: 'json', value });
    await assert.rejects(async () => Array.fromAsync(session.startTurn({ ...task, turnId: parseAgentTurnId('second') }).outputs));
    await session.close({ reason: 'shutdown' });
    await f.dispose();
    const traffic = await f.traffic();
    const schema = f.launch.readOutput!().schema;
    assert.deepEqual((await f.launches()).map(row => row.argv.filter(arg => arg.startsWith('--json-schema'))),
      [[], ['--json-schema=' + JSON.stringify(schema)]]);
    assert.deepEqual(controlsIn(traffic, 'initialize').map(init => init.jsonSchema), [undefined, schema]);
    assert.deepEqual(userFramesIn(traffic).map(line => JSON.parse(line.in!).message.content), [task.parts]);
    const receipt = f.receipt();
    assert.equal(receipt.runtime?.route, login ? 'harness-login' : 'api-key');
    assert.deepEqual([receipt.send, receipt.terminal, receipt.cleanup], ['settled', 'completed', 'confirmed']);
  }
});

test('an ordinary controlled Claude query never receives a schema or publishes an unsolicited value', async t => {
  const f = await prepare(t, [{ awaitUser: 'prompt' }, { write: complete }], true, true);
  const session = await f.open();
  const payload = await terminal(session.startTurn(task));
  assert.deepEqual(payload.structuredOutput, { kind: 'not_requested' });
  await session.close({ reason: 'shutdown' });
  assert.ok((await f.launches()).every(row => row.argv.every(arg => !arg.startsWith('--json-schema'))));
  assert.ok(controlsIn(await f.traffic(), 'initialize').every(init => !('jsonSchema' in init)));
});

test('missing or substituted session output and any turn override are refused before the corresponding native write', async t => {
  const ordinary = await prepare(t, [], false, true);
  await assert.rejects(async () => ordinary.instance.adapter.createSession({ ...ordinary.opening, output: request() }));
  assert.equal((await ordinary.launches()).length, 1);
  assert.deepEqual(userFramesIn(await ordinary.traffic()), []);
  for (const extra of [{}, { output: request('different') }]) {
    const f = await prepare(t, []);
    await assert.rejects(async () => f.instance.adapter.createSession({ ...f.opening, ...extra }));
    assert.equal((await f.launches()).length, 1);
    assert.deepEqual(userFramesIn(await f.traffic()), []);
    assert.equal(f.receipt().send, 'refused');
  }
  for (const output of [request(), undefined]) {
    const f = await prepare(t, []);
    const session = await f.open();
    assert.throws(() => session.startTurn({ ...task, output } as Parameters<typeof session.startTurn>[0]));
    await session.close({ reason: 'shutdown' });
    assert.deepEqual(userFramesIn(await f.traffic()), []);
  }
});

test('a raw Claude result cannot be repaired by dropping undeclared fields, masking secrets or parsing text', async t => {
  for (const [fields, reason] of [
    [{ result: JSON.stringify(value) }, 'missing_output'],
    [{ structured_output: { ...value, 'unexpected-key': true } }, 'schema_mismatch'],
    [{ structured_output: { title: 5 } }, 'schema_mismatch'],
    [{ structured_output: JSON.stringify(value) }, 'schema_mismatch'],
    [{ structured_output: { title: 'withheld-value' } }, 'provider_error'],
    [{ structured_output: { title: 'x'.repeat(17_000) } }, 'output_limit_exceeded'],
  ] as const) {
    const payload = await run(t, { ...result('prompt', 1), ...fields });
    assert.equal(payload.outcome, 'completed');
    assert.deepEqual(payload.structuredOutput, { kind: 'unavailable', reason });
  }
  const guard = createClaudeCodeCredentialGuard([], { always: true })!;
  const queued = withClaudeCodeCredentials(guard, () => controlledClaudeCodeStructuredOutput(complete, request().schema));
  assert.deepEqual(queued, { kind: 'json', value });
  guard.learn([claudeCodeDeclaredSecret(value.title)]);
  assert.deepEqual(guard.replaceData(queued, 'published'), { kind: 'unavailable', reason: 'provider_error' });
});

test('a filtered success never supplies a Claude object even when the terminal carries conforming JSON', async t => {
  for (const stop_reason of ['refusal', 'content_filter', 'max_tokens']) {
    const payload = await run(t, { ...complete, stop_reason });
    assert.equal(payload.outcome, 'completed');
    assert.deepEqual(payload.structuredOutput, { kind: 'unavailable', reason: stop_reason === 'max_tokens' ? 'incomplete' : 'refused' });
  }
  const assistant = { type: 'assistant', session_id: PEER_SESSION, uuid: peerUuid(7), user_message_uuids: ['prompt'],
    message: { id: 'assistant', model: model.value, role: 'assistant', content: [], stop_reason: 'refusal' } };
  const payload = await run(t, complete, [assistant]);
  assert.deepEqual(payload.structuredOutput, { kind: 'unavailable', reason: 'refused' });
  const delta = { type: 'stream_event', session_id: PEER_SESSION, uuid: peerUuid(8), user_message_uuids: ['prompt'],
    event: { type: 'message_delta', delta: { stop_reason: 'refusal' } } };
  assert.deepEqual((await run(t, complete, [delta])).structuredOutput, { kind: 'unavailable', reason: 'refused' });
});

const refusal = { type: 'system', subtype: 'model_refusal_no_fallback', session_id: PEER_SESSION, uuid: peerUuid(9),
  original_model: model.value, refused_user_message_uuid: 'prompt', request_id: null, content: 'Refusal without retry.' };
const unstamped = { type: 'stream_event', session_id: PEER_SESSION, uuid: peerUuid(10),
  event: { type: 'message_delta', delta: { stop_reason: 'refusal' } } };
const background = { ...result('background', 2), origin: { kind: 'task-notification' } };

test('a Claude no-retry refusal for the approved prompt defeats stale JSON across unrelated results', async t => {
  const start = { type: 'stream_event', session_id: PEER_SESSION, uuid: peerUuid(13), user_message_uuids: ['prompt'],
    event: { type: 'message_start', message: { id: 'answer', role: 'assistant', model: model.value, content: [] } } };
  for (const frames of [[refusal], [refusal, unstamped, background], [{ ...unstamped, user_message_uuid: 'prompt' }, background],
    [start, { ...refusal, refused_user_message_uuid: null }], [start, { ...refusal, refused_user_message_uuid: undefined }]]) {
    const payload = await run(t, complete, frames);
    assert.equal(payload.outcome, 'completed');
    assert.deepEqual(payload.structuredOutput, { kind: 'unavailable', reason: 'refused' });
  }
});

test('unassigned, foreign and child refusals cannot disqualify the approved Claude result', async t => {
  const foreign = { ...refusal, refused_user_message_uuid: 'other' };
  const child = { ...refusal, agent_id: 'child', uuid: peerUuid(11) };
  const autonomous = { ...refusal, origin: background.origin, uuid: peerUuid(12) };
  for (const frames of [[unstamped, background], [{ ...refusal, refused_user_message_uuid: null }, background],
    [{ ...refusal, refused_user_message_uuid: undefined }, background],
    [foreign, child, autonomous, { ...unstamped, parent_tool_use_id: 'child-tool' }]]) {
    const payload = await run(t, complete, frames);
    assert.equal(payload.outcome, 'completed');
    assert.deepEqual(payload.structuredOutput, { kind: 'json', value });
  }
  // An unstamped delta still belongs to the current reply in the absence of a competing result.
  assert.deepEqual((await run(t, complete, [unstamped])).structuredOutput, { kind: 'unavailable', reason: 'refused' });
});

test('Claude native retry exhaustion, filtered conversation termination and abort keep distinct terminal outcomes', async t => {
  for (const [terminal_reason, outcome, reason] of [
    ['structured_output_retry_exhausted', 'failed', 'native_retries_exhausted'],
    ['conversation_ended', 'failed', 'provider_error'],
    ['aborted_streaming', 'canceled', 'incomplete'],
  ] as const) {
    const payload = await run(t, { ...complete, terminal_reason });
    assert.equal(payload.outcome, outcome);
    assert.deepEqual(payload.structuredOutput, { kind: 'unavailable', reason });
  }
});

test('a shared or unconfirmed Claude result cannot publish a structured value', async t => {
  const mixed = await run(t, { ...complete, user_message_uuids: ['prompt', 'foreign'] });
  assert.equal(mixed.outcome, 'failed');
  assert.equal(mixed.structuredOutput.kind, 'unavailable');
  const unconfirmed = await run(t, { ...complete, session_id: undefined });
  assert.equal(unconfirmed.structuredOutput.kind, 'unavailable');
});

test('an accepted Claude interrupt suppresses even a late successful structured result', async t => {
  const f = await prepare(t, [{ awaitUser: 'prompt' }, { awaitControl: 'interrupt' }, { write: complete }]);
  const session = await f.open();
  assert.equal(session.interruption.kind, 'supported');
  const settled = terminal(session.startTurn(task));
  await until(async () => userFramesIn(await f.traffic()).length === 1);
  await session.interruption.interruptTurn({ turnId: task.turnId, reason: 'user_requested' });
  const payload = await settled;
  assert.equal(payload.outcome, 'canceled');
  assert.deepEqual(payload.structuredOutput, { kind: 'unavailable', reason: 'incomplete' });
  await session.close({ reason: 'shutdown' });
  assert.equal(userFramesIn(await f.traffic()).length, 1);
});
