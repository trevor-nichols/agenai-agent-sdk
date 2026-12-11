import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import type { ClaudeCodeDiagnostic } from '../src/node/diagnostics.js';
import { launched, result, run } from './support/planPeer.js';
import { collaborationNodes } from './support/recordings.js';
import { controlsIn, openRealPeer, PEER_SESSION, until } from './support/realPeer.js';

const fixture = JSON.parse(readFileSync('fixtures/claude-code-2.1.328/sdk/subagents.json', 'utf8'));
const recorded = fixture.events.find(({ message }: { message?: Record<string, unknown> }) =>
  message?.subtype === 'task_started' && message.task_type === 'local_agent').message;
const task = { ...recorded, session_id: PEER_SESSION };
const refusal = { type: 'control_response', response: { subtype: 'error', request_id: 'stop_task_0', error: 'Scripted task refusal' } };
const success = { type: 'control_response', response: { subtype: 'success', request_id: 'stop_task_1', response: {} } };

async function background(t: Parameters<typeof openRealPeer>[0], firstReply: typeof refusal | typeof success = refusal, replyDelay = 180, direct = true, confirm = false) {
  const diagnostics: ClaudeCodeDiagnostic[] = [];
  const peer = await openRealPeer(t, { responses: { initialize: [launched('default')], stop_task: [firstReply, success] }, steps: [
    { awaitUser: 'prompt-1' }, { write: task }, { write: result('prompt-1', 1) },
    { awaitControl: 'stop_task' }, { pause: replyDelay }, { respond: 'stop_task' },
    ...(confirm ? [{ write: { ...task, subtype: 'task_notification', status: 'stopped', summary: 'Stopped on request.' } }] : []),
    { awaitControl: 'stop_task' }, { respond: 'stop_task' },
  ] }, { limits: { interruptGraceMs: 1000 }, onDiagnostic: (entry) => diagnostics.push(entry) }, direct);
  const session = await peer.session();
  const events = await run(session, 'review-subagent', 'default');
  const found = collaborationNodes(events).find(({ status }) => status === 'running');
  assert.ok(found);
  const collaboration = session.collaboration;
  assert.equal(collaboration.kind, 'supported');
  const control = { collaborationId: found.collaborationId, reason: 'user_requested' };
  const stop = (signal?: AbortSignal) => Promise.resolve(collaboration.controlCollaboration({ control: { ...control, action: 'stop' }, signal } as never));
  const inspect = () => Promise.resolve(collaboration.controlCollaboration({ control: { ...control, action: 'inspect' } } as never));
  const sent = async () => controlsIn(await peer.traffic(), 'stop_task').map(({ task_id }) => task_id);
  const late = () => diagnostics.filter(({ reasonCode, operation }) => reasonCode === 'claude_code_abandoned_call_settled' && operation === 'stop_task').map(({ outcome }) => outcome);
  return { session, stop, inspect, sent, late, instance: peer.instance };
}

for (const cleanup of ['close', 'dispose'] as const) {
  test(`a native stop refusal stays eligible for retry at ${cleanup}`, async (t) => {
    const probe = await background(t);
    await assert.rejects(probe.stop(), /Scripted task refusal/u);
    assert.equal((await probe.inspect()).status, 'running');
    if (cleanup === 'close') await probe.session.close({ reason: 'shutdown' });
    else await probe.instance.dispose();
    assert.deepEqual(await probe.sent(), [task.task_id, task.task_id]);
  });
}

test('a subagent stop caller that aborts before the reply sees an unknown outcome', async (t) => {
  const probe = await background(t);
  const a = new AbortController();
  const one = probe.stop(a.signal);
  await until(async () => (await probe.sent()).length === 1);
  const two = probe.stop();
  void two.catch(() => undefined);
  a.abort();
  await assert.rejects(one, (error) => error === a.signal.reason);
  await assert.rejects(two, /Scripted task refusal/u);
  assert.equal((await probe.inspect()).status, 'running');
  assert.deepEqual(probe.late(), []);
});

test('same-turn abort keeps the running node and reports Claude’s later refusal once', async (t) => {
  const probe = await background(t);
  const caller = new AbortController();
  const pending = probe.stop(caller.signal);
  caller.abort();
  await assert.rejects(pending, (error) => error === caller.signal.reason);
  await until(async () => (await probe.sent()).length === 1);
  assert.equal((await probe.inspect()).status, 'running');
  await until(() => probe.late().length > 0);
  assert.deepEqual(probe.late(), ['refused']);
  assert.equal((await probe.inspect()).status, 'running');
});

test('after the only stop waiter aborts, Claude’s later terminal update changes inspection', async (t) => {
  const probe = await background(t, success, 180, true, true);
  const controller = new AbortController();
  const stop = probe.stop(controller.signal);
  controller.abort();
  await assert.rejects(stop, (error) => error === controller.signal.reason);
  assert.equal((await probe.inspect()).status, 'running');
  await until(async () => (await probe.inspect()).status === 'canceled');
  assert.deepEqual(probe.late(), ['answered']);
});

test('the registry preserves the aborted stop reason as the delegated error cause', async (t) => {
  const probe = await background(t, refusal, 180, false);
  const controller = new AbortController();
  const stop = probe.stop(controller.signal);
  await until(async () => (await probe.sent()).length === 1);
  controller.abort();
  await assert.rejects(stop, (error) => error instanceof Error && error.cause === controller.signal.reason);
  await until(() => probe.late().length > 0);
  assert.deepEqual(probe.late(), ['refused']);
});
