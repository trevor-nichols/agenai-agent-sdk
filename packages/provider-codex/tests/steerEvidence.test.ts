// ------------------------------------------------------------------------------------------------
//                steerEvidence.test.ts - Steering is delivered only once Codex's running turn records it under its client id - Dependencies: steeredCodex
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { CodexAppServerRequest } from '../src/node/protocol.js';
import type { ScriptedCodexProcess } from '../src/testing/index.js';
import {
  STEERED_TURN, clientIdOf, ingested, rejected, resultYet, settledYet, steeredCodexTurn, steersSent, turnEnded, userMessageItem,
} from './support/steeredCodex.js';

/** Codex 0.167.2: every `userMessage` item carries `clientId`, null for input sent without one. */
const ID = { records: 'id' } as const;
const answered = (steer: CodexAppServerRequest, process: ScriptedCodexProcess) =>
  process.push({ id: steer.id, result: { turnId: STEERED_TURN } });

const UNCERTAIN = rejected('codex_turn_steer_delivery_uncertain',
  'Codex may have received the steering input, but whether the turn recorded it was not observed.');

// ------------------------------------------------------------------------------------------------
//                Codex's Answer Admits The Input; The Turn's Record Under The Steer's Client Id Delivers It
// ------------------------------------------------------------------------------------------------

test("Codex's turn/steer answer leaves steering unsettled until the turn records a user message under the steer's own client id", async (t) => {
  const { codex, steer } = await steeredCodexTurn(t, ID, answered);
  const steering = steer('Also cover empty input.');
  const sent = await steering.sent();
  assert.match(clientIdOf(sent), /^agenai-steer-/u);
  assert.equal(sent.params?.expectedTurnId, STEERED_TURN);
  assert.equal(await settledYet(steering.result), 'pending');

  codex.push(userMessageItem(ID, 'input-without-id', null));
  assert.equal(await settledYet(steering.result), 'pending');
  codex.push(userMessageItem(ID, 'another-client-steer', 'another-client-steer'));
  assert.equal(await settledYet(steering.result), 'pending');
  codex.push(userMessageItem(ID, 'steered-input', clientIdOf(sent)));
  assert.deepEqual(await resultYet(steering.result), { status: 'delivered' });
});

test('Codex may record the steered input before it answers', async (t) => {
  const { steer } = await steeredCodexTurn(t, ID, (message, process) => {
    process.push(userMessageItem(ID, 'steered-input', clientIdOf(message)));
    answered(message, process);
  });
  assert.deepEqual(await resultYet(steer('Also cover empty input.').result), { status: 'delivered' });
});

test('a Codex that records client ids takes a second steer while the first awaits its record, and settles each by its own id', async (t) => {
  const { codex, steer } = await steeredCodexTurn(t, ID, answered);
  const first = steer('Also cover empty input.');
  const firstSent = await first.sent();
  const second = steer('And trailing whitespace.');
  const secondSent = await second.sent();
  assert.equal(steersSent(codex).length, 2);

  codex.push(userMessageItem(ID, 'second-input', clientIdOf(secondSent)));
  assert.deepEqual(await resultYet(second.result), { status: 'delivered' });
  assert.equal(await settledYet(first.result), 'pending');
  codex.push(userMessageItem(ID, 'first-input', clientIdOf(firstSent)));
  assert.deepEqual(await resultYet(first.result), { status: 'delivered' });
});

// ------------------------------------------------------------------------------------------------
//                The Turn Ends Without The Input
// ------------------------------------------------------------------------------------------------

test('a turn Codex ends without recording the steered input rejects the steering: Codex dropped it', async (t) => {
  for (const status of ['interrupted', 'completed', 'failed']) {
    await t.test(status, async (child) => {
      const { codex, steer } = await steeredCodexTurn(child, ID, answered);
      const steering = steer('Also cover empty input.');
      await steering.sent();
      codex.push(userMessageItem(ID, 'input-without-id', null));
      codex.push(turnEnded(status));
      assert.deepEqual(await resultYet(steering.result), rejected('codex_turn_steer_not_recorded',
        'Codex ended the turn without recording the steering input, so nothing was applied.'));
    });
  }
});

// ------------------------------------------------------------------------------------------------
//                The Answer Is Lost
// ------------------------------------------------------------------------------------------------

test("when Codex's answer is lost, the turn's record still decides: recorded is delivered, otherwise uncertain", async (t) => {
  await t.test('recorded, then Codex exits before answering', async (child) => {
    const { steer } = await steeredCodexTurn(child, ID, (message, process) => {
      process.push(userMessageItem(ID, 'steered-input', clientIdOf(message)));
      process.exit(1);
    });
    assert.deepEqual(await steer('Also cover empty input.').result, { status: 'delivered' });
  });
  await t.test('Codex exits before recording or answering', async (child) => {
    const { steer } = await steeredCodexTurn(child, ID, (_message, process) => process.exit(1));
    assert.deepEqual(await steer('Also cover empty input.').result, UNCERTAIN);
  });
});

test('a steer Codex never received, because Codex had exited, is rejected rather than left uncertain', async (t) => {
  const { codex, steer } = await steeredCodexTurn(t, ID, answered);
  codex.exit(1);
  await ingested();
  assert.deepEqual(await steer('Also cover empty input.').result,
    rejected('codex_turn_steer_not_sent', 'The steering input was not sent to Codex.'));
  assert.equal(steersSent(codex).length, 0);
});
