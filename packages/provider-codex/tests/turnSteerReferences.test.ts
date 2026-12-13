// ------------------------------------------------------------------------------------------------
//                turnSteerReferences.test.ts - Steering carries the content references turn/steer accepts, mapped as for runs - Dependencies: environmentFixture
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import { parseAgentTurnId, type AgentTurnInputPart } from '@agen-ai/agent-protocol';

import type { CodexJsonObject } from '../src/node/protocol.js';
import { createEnvironmentSession, reviewSkill, skillsList, turnCompleted } from './support/environmentFixture.js';
import { readProviderOutputs, settleWithin } from './support/providerExecutionReader.js';

const THREAD = 'thread-environment';
const NATIVE_TURN = 'native-turn-steered';

/** A session whose turn Codex started and has not finished; Codex accepts `turn/steer` for it. */
async function steerableSession(t: TestContext, changeAfterSelection = false) {
  let changed = false;
  const fixture = await createEnvironmentSession(t, {
    answer: (request, workingDirectory) => {
      if (request.method === 'turn/steer') return { turnId: NATIVE_TURN };
      return changed && request.method === 'skills/list'
        ? skillsList(workingDirectory, [reviewSkill(workingDirectory, { enabled: false })]) : undefined;
    },
  });
  const reference = await fixture.select();
  changed = changeAfterSelection;
  return { fixture, reference };
}

async function startHeldTurn(fixture: Awaited<ReturnType<typeof createEnvironmentSession>>) {
  const held = fixture.server.hold('turn/start');
  const execution = fixture.session.startTurn({ turnId: parseAgentTurnId('codex-steered-turn'), interactionMode: 'default', parts: [{ type: 'text', text: 'Start.' }] });
  const outputs = Array.fromAsync(readProviderOutputs(execution.outputs));
  const start = await settleWithin(held.reached, 'turn/start to reach Codex');
  fixture.server.process.push({ id: start.id, result: { turn: { id: NATIVE_TURN, items: [], status: 'inProgress' } } });
  fixture.server.process.push({ method: 'turn/started', params: { threadId: THREAD, turn: { id: NATIVE_TURN, items: [], status: 'inProgress' } } });
  return async () => {
    fixture.server.process.push({ method: 'turn/completed', params: { threadId: THREAD, turn: { id: NATIVE_TURN, items: [], status: 'completed' } } });
    return settleWithin(outputs, 'the steered turn to end');
  };
}

function steering(fixture: Awaited<ReturnType<typeof createEnvironmentSession>>) {
  if (fixture.session.steering.kind !== 'supported') throw new Error('Codex steering is required.');
  return fixture.session.steering;
}

const sent = (fixture: Awaited<ReturnType<typeof createEnvironmentSession>>, method: string) =>
  fixture.server.requests().filter((request) => request.method === method).map((request) => (request.params as CodexJsonObject).input);

// ------------------------------------------------------------------------------------------------
//                Steering References
// ------------------------------------------------------------------------------------------------

test('steering sends a content reference and its arguments as the same Codex input a run sends', async (t) => {
  const { fixture, reference } = await steerableSession(t);
  const parts: AgentTurnInputPart[] = [{ type: 'text', text: 'Before' }, { ...reference, arguments: 'Review tests' }, { type: 'text', text: 'After' }];
  assert.ok(turnCompleted(await fixture.turn(parts)));
  const complete = await startHeldTurn(fixture);
  const held = fixture.server.hold('turn/steer');
  const steered = steering(fixture).steerTurn({ turnId: parseAgentTurnId('codex-steered-turn'), parts });
  const steer = await settleWithin(held.reached, 'turn/steer to reach Codex');
  held.release();
  // Codex records the steered input in its running turn as a user message carrying the steer's client id.
  const { input, clientUserMessageId } = steer.params as CodexJsonObject;
  fixture.server.process.push({ method: 'item/completed', params: { threadId: THREAD, turnId: NATIVE_TURN,
    item: { type: 'userMessage', id: 'steered-input', content: input!, clientId: clientUserMessageId! } } });
  assert.deepEqual(await settleWithin(steered, 'steering to settle'), { status: 'delivered' });
  const expected = [
    { type: 'text', text: 'Before' },
    { type: 'skill', name: 'review', path: `${fixture.harness.workingDirectory}/.agents/skills/review/SKILL.md` },
    { type: 'text', text: 'Review tests' },
    { type: 'text', text: 'After' },
  ];
  assert.deepEqual(sent(fixture, 'turn/steer'), [expected]);
  assert.deepEqual(sent(fixture, 'turn/start')[0], expected);
  assert.ok(turnCompleted(await complete()));
});

test('steering with a reference the environment no longer selects is rejected with its selection code, and nothing reaches Codex', async (t) => {
  for (const [name, changeAfterSelection, stale, code] of [
    ['stale catalog revision', false, { contentRevision: 999 }, 'codex_environment_selection_stale'],
    ['native registration changed', true, {}, 'codex_environment_selection_changed'],
  ] as const) {
    await t.test(name, async (child) => {
      const { fixture, reference } = await steerableSession(child, changeAfterSelection);
      const complete = await startHeldTurn(fixture);
      const result = await settleWithin(steering(fixture).steerTurn({
        turnId: parseAgentTurnId('codex-steered-turn'), parts: [{ ...reference, ...stale }],
      }), 'steering to settle');
      assert.deepEqual(result, { status: 'rejected', error: {
        code, message: 'The referenced content is not what the Codex environment currently selects.', category: 'unknown', recovery: { kind: 'unknown' },
      } });
      assert.deepEqual(sent(fixture, 'turn/steer'), []);
      assert.ok(turnCompleted(await complete()));
    });
  }
});
