// ------------------------------------------------------------------------------------------------
//                steerOrder.test.ts - Steering a Codex that records no client ids: confirmed by order, one at a time - Dependencies: steeredCodex
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentTurnId } from '@agen-ai/agent-protocol';

import type { CodexAppServerRequest } from '../src/node/protocol.js';
import type { ScriptedCodexProcess } from '../src/testing/index.js';
import { readEventsUntil, readOutputsEnd } from './support/providerExecutionReader.js';
import {
  STEERED_TURN, clientIdOf, ingested, rejected, resultYet, settledYet, steeredCodexTurn, steersSent, turnEnded, userMessageItem,
} from './support/steeredCodex.js';

/** A Codex whose `userMessage` items carry no `clientId` member. */
const ORDER = { records: 'order' } as const;
const answered = (steer: CodexAppServerRequest, process: ScriptedCodexProcess) =>
  process.push({ id: steer.id, result: { turnId: STEERED_TURN } });

const PENDING = rejected('codex_turn_steer_pending',
  'Codex has not confirmed an earlier steering input of this turn, so this one was not sent.');
const UNCONFIRMED = rejected('codex_turn_steer_unconfirmed', 'Codex did not confirm the steering input before the turn ended.');

// ------------------------------------------------------------------------------------------------
//                The Turn's Next User Message After Its Own Input Confirms The Steer
// ------------------------------------------------------------------------------------------------

test("a Codex that records no client ids delivers a steer with the turn's next user message after its own input, once per item", async (t) => {
  const shape = { ...ORDER, ownInput: 'by-test' } as const;
  const { codex, steer } = await steeredCodexTurn(t, shape, answered);
  codex.push(userMessageItem(shape, 'own-input', null, 'item/started'));
  const steering = steer('Also cover empty input.');
  await steering.sent();
  assert.equal(await settledYet(steering.result), 'pending');

  codex.push(userMessageItem(shape, 'own-input', null, 'item/completed'));
  assert.equal(await settledYet(steering.result), 'pending');
  codex.push(userMessageItem(shape, 'steered-input', null, 'item/started'));
  assert.deepEqual(await resultYet(steering.result), { status: 'delivered' });
});

test("the turn's own input, recorded after the steer was written, does not confirm the steer", async (t) => {
  const shape = { ...ORDER, ownInput: 'by-test' } as const;
  const { codex, steer, recordOwnInput } = await steeredCodexTurn(t, shape, answered);
  const steering = steer('Also cover empty input.');
  await steering.sent();
  recordOwnInput();
  assert.equal(await settledYet(steering.result), 'pending');
  codex.push(userMessageItem(shape, 'steered-input', null));
  assert.deepEqual(await resultYet(steering.result), { status: 'delivered' });
});

test("user messages a subagent's thread records after the steer never confirm it", async (t) => {
  const { codex, steer } = await steeredCodexTurn(t, ORDER, answered);
  const steering = steer('Also cover empty input.');
  await steering.sent();
  for (const id of ['child-own-input', 'child-later-input']) {
    codex.push({ method: 'item/completed', params: { threadId: 'thread-child', turnId: 'turn-child', item: { type: 'userMessage', id, content: [] } } });
  }
  assert.equal(await settledYet(steering.result), 'pending');
  codex.push(userMessageItem(ORDER, 'steered-input', null));
  assert.deepEqual(await resultYet(steering.result), { status: 'delivered' });
});

// ------------------------------------------------------------------------------------------------
//                One Steer Outstanding At A Time
// ------------------------------------------------------------------------------------------------

test('while a steer awaits confirmation by order, a second steer is rejected with nothing written; once confirmed, the next goes out', async (t) => {
  const { codex, steer } = await steeredCodexTurn(t, ORDER, answered);
  const first = steer('Also cover empty input.');
  await first.sent();
  assert.deepEqual(await resultYet(steer('And trailing whitespace.').result), PENDING);
  assert.equal(steersSent(codex).length, 1);

  codex.push(userMessageItem(ORDER, 'first-input', null));
  assert.deepEqual(await resultYet(first.result), { status: 'delivered' });
  const third = steer('And tabs.');
  await third.sent();
  assert.equal(steersSent(codex).length, 2);
});

test('before Codex records any user message a second steer is rejected too; once one shows Codex records client ids, a second goes out', async (t) => {
  const shape = { records: 'id', ownInput: 'by-test' } as const;
  const { codex, steer, recordOwnInput } = await steeredCodexTurn(t, shape, answered);
  const first = steer('Also cover empty input.');
  const firstSent = await first.sent();
  assert.deepEqual(await resultYet(steer('And trailing whitespace.').result), PENDING);
  assert.equal(steersSent(codex).length, 1);

  recordOwnInput();
  const third = steer('And tabs.');
  await third.sent();
  assert.equal(steersSent(codex).length, 2);
  codex.push(userMessageItem(shape, 'first-input', clientIdOf(firstSent)));
  assert.deepEqual(await resultYet(first.result), { status: 'delivered' });
  assert.equal(await settledYet(third.result), 'pending');
});

test("aborting a written steer keeps its append position and leaves the session usable", async (t) => {
  const { codex, steer } = await steeredCodexTurn(t, ORDER, answered);
  const controller = new AbortController();
  const first = steer('First revision.', controller.signal);
  await first.sent();
  assert.equal(await settledYet(first.result), 'pending');
  controller.abort();
  // The caller's own abort ends only its own wait: the written steer's result is `accepted`.
  assert.deepEqual(await resultYet(first.result), { status: 'accepted' });
  assert.deepEqual(await resultYet(steer('Second revision.').result), PENDING);
  assert.equal(steersSent(codex).length, 1);

  codex.push(userMessageItem(ORDER, 'first-input', null));
  await ingested();
  const third = steer('Third revision.');
  await third.sent();
  assert.equal(steersSent(codex).length, 2);
  assert.equal(await settledYet(third.result), 'pending');
  codex.push(userMessageItem(ORDER, 'third-input', null));
  assert.deepEqual(await resultYet(third.result), { status: 'delivered' });
});

// ------------------------------------------------------------------------------------------------
//                The Turn Ends First
// ------------------------------------------------------------------------------------------------

test('a turn Codex ends before confirming the steer rejects it as unconfirmed', async (t) => {
  for (const status of ['completed', 'interrupted', 'failed']) {
    await t.test(status, async (child) => {
      const { codex, steer } = await steeredCodexTurn(child, ORDER, answered);
      const steering = steer('Also cover empty input.');
      await steering.sent();
      codex.push(turnEnded(status));
      assert.deepEqual(await resultYet(steering.result), UNCONFIRMED);
    });
  }
});

test('an unconfirmed steer leaves the session usable: the turn ends and the next turn starts', async (t) => {
  const { codex, session, execution, steer } = await steeredCodexTurn(t, ORDER, answered);
  const steering = steer('Also cover empty input.');
  await steering.sent();
  codex.push(turnEnded('completed'));
  assert.deepEqual(await resultYet(steering.result), UNCONFIRMED);
  await readEventsUntil(execution.outputs, (event) => event.type === 'turn.completed', 'the steered turn to end');
  await readOutputsEnd(execution.outputs);

  const next = session.startTurn({
    turnId: parseAgentTurnId('codex-steer-next-turn'), interactionMode: 'default', parts: [{ type: 'text', text: 'Now the lexer.' }],
  });
  await readEventsUntil(next.outputs, (event) => event.type === 'turn.started', 'the next turn to start');
  assert.equal(codex.sentMessages.filter((message) => 'method' in message && message.method === 'turn/start').length, 2);
});
