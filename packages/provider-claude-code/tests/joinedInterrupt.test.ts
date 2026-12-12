import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { parseAgentTurnId } from '@agen-ai/agent-protocol';
import type { ClaudeCodeDiagnostic } from '../src/node/diagnostics.js';
import { launched, run } from './support/planPeer.js';
import { controlsIn, openRealPeer, PEER_SESSION, type ScriptedClaudeCodePeerStep, until, userFramesIn } from './support/realPeer.js';

const recording = JSON.parse(readFileSync('fixtures/claude-code-2.1.328/sdk/interrupt.json', 'utf8'));
const recordedEnd = recording.events.find(({ message }: { message?: { type: string; terminal_reason?: string } }) =>
  message?.type === 'result' && message.terminal_reason === 'aborted_tools').message;
const terminal = { ...recordedEnd, session_id: PEER_SESSION, user_message_uuids: ['prompt-1'] };

async function setup(t: Parameters<typeof openRealPeer>[0], steps: ScriptedClaudeCodePeerStep[], grace = 1800) {
  const diagnostics: ClaudeCodeDiagnostic[] = [];
  const peer = await openRealPeer(t, { responses: { initialize: [launched('default')] },
    steps: [{ awaitUser: 'prompt-1' }, { awaitControl: 'interrupt' }, ...steps] },
  { limits: { interruptGraceMs: grace }, onDiagnostic: (entry) => diagnostics.push(entry) }, true);
  const session = await peer.session();
  const turnId = parseAgentTurnId('joined-interrupt');
  const turn = run(session, turnId, 'default');
  void turn.catch(() => undefined);
  await until(async () => userFramesIn(await peer.traffic()).length === 1);
  const port = session.interruption;
  assert.equal(port.kind, 'supported');
  const send = (signal?: AbortSignal) => port.interruptTurn({ turnId, signal } as never);
  const sent = async () => controlsIn(await peer.traffic(), 'interrupt').length;
  const late = () => diagnostics.filter((entry) => entry.reasonCode === 'claude_code_abandoned_call_settled' && entry.operation === 'interrupt')
    .map(({ outcome }) => outcome);
  return { session, instance: peer.instance, turn, send, sent, late, traffic: peer.traffic };
}

for (const join of ['close', 'dispose'] as const) {
  test(`a waiting ${join} caller owns the receipt even when both interrupt callers abort`, async (t) => {
    const probe = await setup(t, [{ respond: 'interrupt' }, { write: terminal }]);
    await assert.rejects(Promise.resolve(probe.send(AbortSignal.abort())), { name: 'AbortError' });
    assert.equal(await probe.sent(), 0);
    const a = new AbortController();
    const one = probe.send(a.signal);
    const b = new AbortController();
    const two = probe.send(b.signal);
    const cleanup = join === 'close' ? probe.session.close({ reason: 'shutdown' }) : probe.instance.dispose();
    a.abort();
    b.abort();
    assert.deepEqual([(await one).status, (await two).status], ['accepted', 'accepted']);
    assert.deepEqual(probe.late(), []);
    await cleanup;
    await probe.turn;
    assert.equal(await probe.sent(), 1);
    assert.deepEqual(probe.late(), []);
  });
}

test('an application caller stays on the shared interrupt while another aborts', async (t) => {
  const probe = await setup(t, [{ respond: 'interrupt' }, { write: terminal }]);
  const a = new AbortController();
  const one = probe.send(a.signal);
  const two = probe.send();
  a.abort();
  assert.equal((await one).status, 'accepted');
  assert.equal((await two).status, 'completed');
  assert.equal(await probe.sent(), 1);
  assert.deepEqual(probe.late(), []);
});

test('a later application caller receives completion after the first caller times out', async (t) => {
  const probe = await setup(t, [{ pause: 540 }, { respond: 'interrupt' }, { write: terminal }], 400);
  const one = probe.send();
  await until(async () => await probe.sent() === 1);
  await delay(220);
  const two = probe.send();
  assert.equal((await one).status, 'accepted');
  assert.deepEqual(probe.late(), []);
  assert.equal((await two).status, 'completed');
  assert.deepEqual(probe.late(), []);
});

test('the last application caller gets a late receipt after its own grace', async (t) => {
  const probe = await setup(t, [{ pause: 650 }, { respond: 'interrupt' }, { write: terminal }], 230);
  assert.equal((await probe.send()).status, 'accepted');
  assert.deepEqual(probe.late(), []);
  await probe.turn;
  assert.equal(await probe.sent(), 1);
  assert.deepEqual(probe.late(), ['answered']);
});

test('a last application abort is diagnosed once even if close must wait for exit', async (t) => {
  const probe = await setup(t, [{ pause: 15000 }, { respond: 'interrupt' }], 400);
  const a = new AbortController();
  const one = probe.send(a.signal);
  await until(async () => await probe.sent() === 1);
  const closing = probe.session.close({ reason: 'shutdown' });
  a.abort();
  assert.equal((await one).status, 'accepted');
  assert.deepEqual(probe.late(), []);
  await closing;
  await until(() => probe.late().length !== 0);
  assert.deepEqual(probe.late(), ['unanswered']);
});

test('close ending the public wait without a native turn result keeps that wait attended', async (t) => {
  const probe = await setup(t, [{ pause: 15000 }, { respond: 'interrupt' }], 600);
  const one = probe.send();
  await until(async () => await probe.sent() === 1);
  const closing = probe.session.close({ reason: 'shutdown' });
  assert.equal((await one).status, 'accepted');
  await closing;
  await probe.instance.dispose();
  assert.deepEqual(probe.late(), []);
});

test('cleanup alone can outwait its grace without an application abandonment report', async (t) => {
  const probe = await setup(t, [{ pause: 15000 }, { respond: 'interrupt' }], 400);
  await probe.session.close({ reason: 'shutdown' });
  await probe.turn;
  assert.deepEqual(await probe.instance.dispose(), { cleanup: 'completed' });
  assert.equal(await probe.sent(), 1);
  assert.deepEqual(probe.late(), []);
});
