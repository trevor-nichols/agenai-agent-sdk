// ------------------------------------------------------------------------------------------------
//                planModeRestore.test.ts - A plan turn's agent goes back at its end, and close restores what is left (item 7)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { createOpenCodeHarness, type OpenCodeHarness, openCodeSelectedConfiguration, openCodeSyntheticTurn, openCodeTurn, OPENCODE_TEST_SESSION,
  runOpenCodeTurn } from './support/harness.js';

const found = { agent: 'build', model: { providerID: 'openai', id: 'gpt-6.1-sol', variant: 'default' } };
const sessions = { [OPENCODE_TEST_SESSION]: { id: OPENCODE_TEST_SESSION, ...found } };

/** Every write to the session's agent or model, and each prompt, in order. */
const writes = (harness: OpenCodeHarness) => harness.requests()
  .filter((entry) => entry.kind === 'request' && entry.method === 'POST' && /\/(agent|model|prompt)$/u.test(String(entry.path)))
  .map((entry) => [String(entry.path).replace(`/api/session/${OPENCODE_TEST_SESSION}/`, ''), entry.body?.agent ?? entry.body?.model ?? null]);

test('a plan turn leaves OpenCode\'s session on the agent it found once the turn ends, before any later setting or close', async () => {
  const harness = await createOpenCodeHarness({ sessions, events: [openCodeSyntheticTurn([], 'msg_plan_turn')] });
  try {
    const session = await harness.resumeSession();
    const events = await runOpenCodeTurn(session, openCodeTurn('Plan it', '1', 'plan'));
    assert.equal(events.at(-1)?.type, 'turn.completed');
    assert.deepEqual(writes(harness), [['agent', 'plan'], ['prompt', null], ['agent', 'build']]);
    assert.ok(!events.some((event) => event.type === 'runtime.warning'), 'OpenCode confirmed the restored agent');
  } finally {
    await harness.dispose();
  }
});

test('a session closed while its plan turn runs puts back the agent and the chosen model, to what OpenCode held before', async () => {
  const running = openCodeSyntheticTurn([], 'msg_plan_running').slice(0, -1);
  const harness = await createOpenCodeHarness({ sessions, events: [running] });
  try {
    const session = await harness.resumeSession(openCodeSelectedConfiguration([{ key: 'model', optionId: 'openai/gpt-6.1-terra' }]));
    const execution = session.startTurn(openCodeTurn('Plan it', '1', 'plan'));
    for await (const output of execution.outputs) {
      if (output.kind === 'event' && output.event.type === 'turn.started') break;
    }
    await session.close({ reason: 'idle' });
    assert.deepEqual(writes(harness), [
      ['agent', 'plan'], ['model', { providerID: 'openai', id: 'gpt-6.1-terra', variant: 'default' }], ['prompt', null],
      ['agent', 'build'], ['model', found.model],
    ]);
  } finally {
    await harness.dispose();
  }
});
