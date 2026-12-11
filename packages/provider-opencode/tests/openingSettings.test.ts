// ------------------------------------------------------------------------------------------------
//                openingSettings.test.ts - Settings the first turn needs are read before it starts (item 6, item 7)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { openCodeSessionSelections } from '../src/node/configurationCatalog.js';
import { openCodeBackgroundWrites } from '../src/node/joinedCalls.js';
import { createOpenCodeSessionSettings, OpenCodeSessionSettingsError } from '../src/node/sessionSettings.js';
import { createOpenCodeHarness, type OpenCodeHarness, openCodeSelectedConfiguration, openCodeSyntheticTurn, openCodeTurn, OPENCODE_TEST_SESSION,
  runOpenCodeTurn } from './support/harness.js';

/** Every write to the session's agent or model, and each prompt, in order. */
const writes = (harness: OpenCodeHarness) => harness.requests()
  .filter((entry) => entry.kind === 'request' && entry.method === 'POST' && /\/(agent|model|prompt)$/u.test(String(entry.path)))
  .map((entry) => [String(entry.path).replace(`/api/session/${OPENCODE_TEST_SESSION}/`, ''), entry.body?.agent ?? entry.body?.model ?? null]);

test('a fresh session whose configuration reads OpenCode holds still applies a variant chosen for OpenCode\'s default model: '
  + 'opening read the default model first', { timeout: 30_000 }, async () => {
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([], 'msg_variant_turn')],
    configReads: Array.from({ length: 8 }, () => ({ delayMs: 600_000 })) } as never,
  { options: { limits: { requestTimeoutMs: 1_000, serverStartTimeoutMs: 10_000 } } });
  try {
    const session = await harness.createSession(openCodeSelectedConfiguration([{ key: 'variant', optionId: 'low' }]));
    const events = await runOpenCodeTurn(session, openCodeTurn('Go', '1'));
    assert.equal(events.at(-1)?.type, 'turn.completed');
    assert.deepEqual(writes(harness), [['model', { providerID: 'openai', id: 'gpt-6.2-sol', variant: 'low' }], ['prompt', null]]);
  } finally {
    await harness.dispose();
  }
});

test('a plan turn on a fresh session whose agent list OpenCode answers late puts OpenCode\'s own agent back, so the next default '
  + 'turn runs under it', { timeout: 30_000 }, async () => {
  const harness = await createOpenCodeHarness({ agentDelayMs: 900,
    events: [[...openCodeSyntheticTurn([], 'msg_cold_plan'), ...openCodeSyntheticTurn([], 'msg_cold_default')]] } as never);
  try {
    const session = await harness.createSession();
    await runOpenCodeTurn(session, openCodeTurn('Plan it', '1', 'plan'));
    await runOpenCodeTurn(session, openCodeTurn('Build it', '2'));
    assert.deepEqual(writes(harness), [['agent', 'plan'], ['prompt', null], ['agent', 'build'], ['prompt', null]]);
  } finally {
    await harness.dispose();
  }
});

test('plan mode\'s agent is never written without a value to put back: with none known, the turn is refused before any write', async () => {
  const requests: { method: string; path: string }[] = [];
  const client = {
    async request(input: { method: string; path: string }) {
      requests.push({ method: input.method, path: input.path });
      return { data: { id: OPENCODE_TEST_SESSION } } as never;
    },
  };
  const settings = createOpenCodeSessionSettings({ nativeSessionId: OPENCODE_TEST_SESSION, selections: openCodeSessionSelections(openCodeSelectedConfiguration()) });
  await assert.rejects(settings.beginTurn({ client, owner: openCodeBackgroundWrites, interactionMode: 'plan', effective: { agents: [{ id: 'plan', label: 'Plan' }], models: [] } as never }),
  (error: unknown) => error instanceof OpenCodeSessionSettingsError && error.reasonCode === 'opencode_plan_agent_unrestorable');
  assert.deepEqual(requests.filter(({ method }) => method === 'POST'), []);
});
