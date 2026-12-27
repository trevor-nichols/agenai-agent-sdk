// ------------------------------------------------------------------------------------------------
//                adapterSteering.test.ts - Codex steering of the active native turn through the public driver - Dependencies: codexHarness, testing
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { parseAgentTurnId, type AgentTurnInputPart } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

import { createScriptedCodexProcess, type ScriptedCodexProcess } from '../src/testing/index.js';
import { codexSessionInput, createCodexTestInstance } from './support/codexHarness.js';
import { providerOutputIterator, readEventsUntil, readProviderOutputs, settleWithin } from './support/providerExecutionReader.js';
import { report } from './support/selectionTurn.js';
import { verificationAccount } from './support/verificationPeer.js';
import { approvedSession, assertUnsent, submit, task } from './support/verifiedSession.js';

// ------------------------------------------------------------------------------------------------
//                Fixtures
// ------------------------------------------------------------------------------------------------

const TURN_ID = parseAgentTurnId('codex-turn-202');

function turnInput(text = 'summarize the workspace') {
  return { turnId: TURN_ID, interactionMode: 'default' as const, summary: text, parts: [{ type: 'text' as const, text }] };
}

function eventTypes(outputs: readonly AgentProviderOutput[]): readonly string[] {
  return outputs.flatMap((output) => output.kind === 'event' ? [output.event.type] : []);
}

function sentCount(codex: ScriptedCodexProcess, method: string): number {
  return codex.sentMessages.filter((message) => 'method' in message && message.method === method).length;
}

/** Waits until Codex received `method`, or until `outcome` settled without it, which the caller's assertions then report. */
async function waitForSentMethod(codex: ScriptedCodexProcess, method: string, outcome?: unknown): Promise<void> {
  let settled = false;
  if (outcome !== undefined) void Promise.resolve(outcome).then(() => { settled = true; }, () => { settled = true; });
  const deadline = Date.now() + 1_000;
  while (sentCount(codex, method) === 0 && !settled) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${method}.`);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

function sentSteer(codex: ScriptedCodexProcess) {
  const steer = codex.sentMessages.find((message) => 'method' in message && message.method === 'turn/steer');
  assert.ok(steer && 'params' in steer && steer.params);
  return steer.params;
}

/** Codex records the steered input in its running turn as a user message carrying the steer's client id. */
function recordSteer(codex: ScriptedCodexProcess, threadId: string, nativeTurnId: string) {
  const { input, clientUserMessageId } = sentSteer(codex);
  const item = { type: 'userMessage', id: 'steered-input', content: input!, clientId: clientUserMessageId! };
  codex.push({ method: 'item/started', params: { threadId, turnId: nativeTurnId, item } });
  codex.push({ method: 'item/completed', params: { threadId, turnId: nativeTurnId, item } });
}

/** A session whose first turn Codex has started as `nativeTurnId`, with its reader already pulling. */
async function activeTurn(t: TestContext, threadId: string, nativeTurnId: string, text?: string) {
  const codex = createScriptedCodexProcess([
    { id: 'agenai-codex-1', result: {} },
    { id: 'agenai-codex-2', result: { config: {} } },
    { id: 'agenai-codex-3', result: { requirements: null } },
    { id: 'agenai-codex-4', result: { thread: { id: threadId } } },
  ]);
  const harness = await createCodexTestInstance({ processes: [codex] });
  t.after(() => harness.dispose());
  const session = await harness.adapter.createSession(codexSessionInput(harness));
  const { outputs } = session.startTurn(turnInput(text));
  const pending = providerOutputIterator(outputs).next();
  await waitForSentMethod(codex, 'turn/start');
  codex.push({ id: 'agenai-codex-5', result: { turn: { id: nativeTurnId, status: 'inProgress' } } });
  codex.push({ method: 'turn/started', params: { threadId, turn: { id: nativeTurnId } } });
  assert.equal(session.steering.kind, 'supported');
  if (session.steering.kind !== 'supported') throw new Error('Codex steering is required.');
  const steering = session.steering;
  const complete = async () => {
    codex.push({ method: 'turn/completed', params: { threadId, turn: { id: nativeTurnId, status: 'completed' } } });
    const observed = [(await pending).value!, ...await Array.fromAsync(readProviderOutputs(outputs))];
    await session.close({ reason: 'other' });
    return observed;
  };
  return { codex, session, steering, outputs, pending, complete, workingDirectory: harness.workingDirectory };
}

// ------------------------------------------------------------------------------------------------
//                Steering
// ------------------------------------------------------------------------------------------------

test('Codex steers the exact active native turn without starting a second turn', async (t) => {
  const { codex, steering, complete } = await activeTurn(t, 'thr_steer', 'native-turn-active', 'initial instruction');
  const steered = steering.steerTurn({
    turnId: TURN_ID,
    parts: [
      { type: 'text', text: 'do not change that file' },
      { type: 'text', text: 'also run the integration tests' },
    ],
    summary: 'Steer active Codex turn',
  });
  await waitForSentMethod(codex, 'turn/steer', steered);
  const clientUserMessageId = sentSteer(codex).clientUserMessageId;
  assert.match(String(clientUserMessageId), /^agenai-steer-[0-9a-f-]{36}$/u);
  assert.deepEqual(codex.sentMessages.find((message) => 'method' in message && message.method === 'turn/steer'), {
    id: 'agenai-codex-6',
    method: 'turn/steer',
    params: {
      threadId: 'thr_steer',
      input: [{ type: 'text', text: 'do not change that file\nalso run the integration tests' }],
      expectedTurnId: 'native-turn-active',
      clientUserMessageId,
    },
  });
  let settled = false;
  void Promise.resolve(steered).then(() => { settled = true; });
  codex.push({ id: 'agenai-codex-6', result: { turnId: 'native-turn-active' } });
  await new Promise<void>((resolve) => setTimeout(resolve, 25));
  assert.equal(settled, false, "Codex's receipt admits the input to the running turn; only its user message item records it");
  recordSteer(codex, 'thr_steer', 'native-turn-active');
  assert.deepEqual(await steered, { status: 'delivered' });

  codex.push({ method: 'item/agentMessage/delta', params: {
    threadId: 'thr_steer', turnId: 'native-turn-active', itemId: 'msg_after_steer', delta: 'Continuing the same turn.',
  } });
  const outputs = await complete();
  assert.equal(sentCount(codex, 'turn/start'), 1);
  assert.deepEqual(eventTypes(outputs),
    ['turn.started', 'item.started', 'item.completed', 'content.delta', 'usage.observed', 'turn.completed']);
});

test('Codex classifies native steering rejection and lost receipt distinctly', async (t) => {
  await t.test('unsupported canonical input before provider invocation', async (child) => {
    const { codex, steering, complete, workingDirectory } = await activeTurn(child, 'thr_input', 'native-input');
    const image: AgentTurnInputPart = { type: 'image', source: {
      type: 'local_file', path: join(workingDirectory, 'missing-reference.png'), sha256: 'a'.repeat(64),
      mediaType: 'image/png', byteSize: 128, widthPixels: 1, heightPixels: 1,
    } };
    const result = await steering.steerTurn({ turnId: TURN_ID, parts: [image] });
    assert.equal(result.status, 'rejected');
    if (result.status === 'rejected') assert.equal(result.error.code, 'codex_turn_steer_input_unsupported');
    assert.equal(sentCount(codex, 'turn/steer'), 0);
    await complete();
  });

  for (const [name, answer, status, code] of [
    ['receipt with a field a newer Codex added', { result: { turnId: 'native-receipt', accepted: true } }, 'delivered', undefined],
    ['receipt for another turn leaves the runtime session usable', { result: { turnId: 'native-other' } }, 'rejected', 'codex_turn_steer_receipt_mismatch'],
    ['structured native rejection', { error: { code: -32602, message: 'expected turn does not match active turn' } },
      'rejected', 'codex_turn_steer_rejected'],
  ] as const) {
    await t.test(name, async (child) => {
      const { codex, steering, complete } = await activeTurn(child, 'thr_receipt', 'native-receipt');
      const steered = steering.steerTurn({ turnId: TURN_ID, parts: [{ type: 'text', text: 'instruction' }] });
      await waitForSentMethod(codex, 'turn/steer', steered);
      codex.push({ id: 'agenai-codex-6', ...answer });
      if ('result' in answer && answer.result.turnId === 'native-receipt') recordSteer(codex, 'thr_receipt', 'native-receipt');
      const result = await steered;
      // An accepted steering receipt carries no error. Only refusal and uncertain delivery carry a code.
      const errorCode = result.status === 'rejected' || result.status === 'delivery_uncertain' ? result.error.code : undefined;
      assert.deepEqual({ status: result.status, code: errorCode }, { status, code });
      await complete();
    });
  }

  await t.test('transport loss after request write', async (child) => {
    const { codex, session, steering, outputs, pending } = await activeTurn(child, 'thr_uncertain', 'native-uncertain');
    await pending;
    const steered = steering.steerTurn({ turnId: TURN_ID, parts: [{ type: 'text', text: 'possibly delivered instruction' }] });
    await waitForSentMethod(codex, 'turn/steer');
    codex.exit(1);
    const result = await steered;
    assert.equal(result.status, 'rejected');
    if (result.status === 'rejected') assert.equal(result.error.code, 'codex_turn_steer_delivery_uncertain');
    await assert.rejects(Array.fromAsync(readProviderOutputs(outputs)), /closed/u);
    await session.close({ reason: 'other' });
  });
});

for (const revoke of [false, true]) {
  test(`completion during a steering check reports ${revoke ? 'revoked' : 'unchanged'} approval`, async (t) => {
    const terminal = Promise.withResolvers<void>();
    const checking = Promise.withResolvers<void>();
    const reply = Promise.withResolvers<void>();
    t.after(() => { terminal.resolve(); reply.resolve(); });
    let steering = false;
    const run = await approvedSession(t, {
      reads: { 'account/read': () => {
        if (steering) checking.resolve();
        return { result: verificationAccount('user-one', 'workspace-one'), ...(steering && { after: reply.promise }) };
      } },
      turn: ({ threadId }) => ({
        terminalAfter: terminal.promise,
        beforeReceipt: [{ method: 'thread/settings/updated', params: {
          threadId, threadSettings: { model: 'gpt-5.6-luna', effort: 'low', modelProvider: 'openai' },
        } }],
      }),
    });
    const { session } = run;
    const { outputs } = session.startTurn(task);
    await readEventsUntil(outputs, event => event.type === 'turn.started', 'the original turn');
    assert.equal(session.steering.kind, 'supported');
    steering = true;
    const result = session.steering.steerTurn({ turnId: task.turnId, parts: task.parts });
    await settleWithin(checking.promise, 'the steering account check');
    if (revoke) run.approvals.clear();
    terminal.resolve();
    const selection = report(await settleWithin(Array.fromAsync(readProviderOutputs(outputs)), 'completion before the steering reply'));
    reply.resolve();
    assert.equal((await result).status, 'rejected');
    assert.equal(run.peer.writes('turn/steer').length, 0);
    assert.equal(selection.kind, 'reported');
    assert.equal(selection.admission, revoke ? 'invalidated' : 'checked_before_send');
    if (revoke) await assertUnsent(run);
    else await submit(session, { turnId: parseAgentTurnId('after-steering') });
  });
}
