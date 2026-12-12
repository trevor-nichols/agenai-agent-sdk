// ------------------------------------------------------------------------------------------------
//                sessionSettingsOwnership.test.ts - The provider restores only what it changed, to what it found
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentProviderSession } from '@agen-ai/agent-runtime';

import { createOpenCodeAttachHarness } from './support/attachHarness.js';
import {
  createOpenCodeHarness,
  openCodeSelectedConfiguration,
  openCodeSyntheticTurn,
  openCodeTurn,
  OPENCODE_TEST_SESSION,
  runOpenCodeTurn,
} from './support/harness.js';

const found = { agent: 'review', model: { providerID: 'openai', id: 'gpt-6.1-sol', variant: 'high' } };
/** The resumed OpenCode session holds a custom agent and a model variant someone chose in OpenCode itself. */
const sessions = { [OPENCODE_TEST_SESSION]: { id: OPENCODE_TEST_SESSION, ...found } };
const turns = (count: number) => Array.from({ length: count }, (_, index) => openCodeSyntheticTurn([], `msg_settings_turn${index}`)).flat();

/** Every write to the session's agent or model, and each prompt, in order. */
const writes = (requests: readonly Readonly<Record<string, any>>[]) => requests
  .filter((entry) => entry.method === 'POST' && /\/(agent|model|prompt)$/u.test(entry.path))
  .map((entry) => [entry.path.replace(`/api/session/${OPENCODE_TEST_SESSION}/`, ''), entry.body.agent ?? entry.body.model ?? null]);

function select(session: AgentProviderSession, key: string, optionId: string) {
  assert.equal(session.configuration.kind, 'selectable');
  if (session.configuration.kind !== 'selectable') throw new Error('configuration is not selectable');
  return session.configuration.applyConfigurationSelection({ selection: {
    key, expectedCatalogRevision: 1, expectedFieldRevision: 1, value: { fieldKind: 'single_select', optionId },
  } });
}

test('a resumed session keeps the agent and model it held until the provider changes one, then gets that value back', async () => {
  const harness = await createOpenCodeHarness({ sessions, events: [turns(3)] });
  try {
    const session = await harness.resumeSession();
    await runOpenCodeTurn(session, openCodeTurn('Look around', '1'));
    await runOpenCodeTurn(session, openCodeTurn('Plan it', '2', 'plan'));
    await runOpenCodeTurn(session, openCodeTurn('Build it', '3'));
    assert.deepEqual(writes(harness.requests()), [['prompt', null], ['agent', 'plan'], ['prompt', null], ['agent', 'review'], ['prompt', null]]);
  } finally {
    await harness.dispose();
  }
});

test('every path that changes the session\'s settings leaves OpenCode holding what it held once all return to OpenCode default', async () => {
  const harness = await createOpenCodeHarness({ sessions, events: [turns(3)] });
  try {
    const session = await harness.resumeSession(openCodeSelectedConfiguration([{ key: 'model', optionId: 'openai/gpt-6.1-terra' }]));
    await runOpenCodeTurn(session, openCodeTurn('Use the chosen model', '1'));
    assert.deepEqual(await select(session, 'agent', 'plan'), { status: 'completed' });
    assert.deepEqual(await select(session, 'model', 'opencode-default'), { status: 'completed' });
    assert.deepEqual(await select(session, 'agent', 'opencode-default'), { status: 'completed' });
    await runOpenCodeTurn(session, openCodeTurn('Plan it', '2', 'plan'));
    await runOpenCodeTurn(session, openCodeTurn('Build it', '3'));
    assert.deepEqual(writes(harness.requests()), [
      ['model', { providerID: 'openai', id: 'gpt-6.1-terra', variant: 'default' }], ['prompt', null],
      ['agent', 'plan'],
      ['model', found.model],
      ['agent', 'review'],
      ['agent', 'plan'], ['prompt', null],
      ['agent', 'review'], ['prompt', null],
    ]);
  } finally {
    await harness.dispose();
  }
});

test('a value another client set after the provider\'s change is OpenCode\'s own and stays', { timeout: 30_000 }, async () => {
  const harness = await createOpenCodeAttachHarness({ sessions, events: [turns(2)] });
  try {
    const session = await harness.resumeSession();
    const planning = session.startTurn(openCodeTurn('Plan it', '1', 'plan'));
    for await (const output of planning.outputs) {
      if (output.kind !== 'event' || output.event.type !== 'turn.started') continue;
      const other = await fetch(`${harness.server().url}/api/session/${OPENCODE_TEST_SESSION}/agent`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ agent: 'another-clients-agent' }) });
      assert.equal(other.status, 204);
    }
    await runOpenCodeTurn(session, openCodeTurn('Build it', '2'));
    assert.deepEqual(writes(harness.requests()).filter(([path]) => path === 'agent'), [['agent', 'plan'], ['agent', 'another-clients-agent']]);
  } finally {
    await harness.dispose();
  }
});
