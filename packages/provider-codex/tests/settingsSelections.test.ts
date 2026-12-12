// ------------------------------------------------------------------------------------------------
//                settingsSelections.test.ts - A selection becomes intent only once Codex accepts it, and nothing acts on it before - Dependencies: turnSettingsSession
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentProviderSession } from '@agen-ai/agent-runtime';

import { applySelection } from './support/effectiveConfigurationInstance.js';
import { completedTurn, runTurn, scriptedSession, sent } from './support/turnSettingsSession.js';

const REFUSED = { code: -32600, message: 'Invalid request: unknown model' };

async function shown(session: AgentProviderSession, key: string) {
  if (session.configuration.kind !== 'selectable') throw new Error('Codex sessions are selectable.');
  return (await session.configuration.listConfiguration()).fields.find((field) => field.key === key)?.currentValue;
}

test('a choice Codex refuses changes nothing: the session shows its intent again and the next turn does not send it', async (t) => {
  const { harness, session } = await scriptedSession(t, 'refused-choice', 'started', {}, {
    configRead: () => ({ result: { config: {} } }),
    turnStart: (count, id) => count === 2 ? [{ id, error: REFUSED }] : completedTurn(id, `turn-${count}`),
  });
  await applySelection(session, 'model', 'gpt-6-luna');
  assert.equal(await shown(session, 'model'), 'gpt-6-luna');
  await assert.rejects(runTurn(session, 'refused-choice-2'));
  const after = await shown(session, 'model');
  await runTurn(session, 'refused-choice-3');

  assert.deepEqual({ after, models: sent(harness.sessions, 'turn/start').map(({ model }) => model) },
    { after: 'codex-default', models: [undefined, 'gpt-6-luna', undefined] });
});

test('a selection is not acted on before a request carries it: no update, no new Codex, and the next turn carries it', async (t) => {
  const { harness, session } = await scriptedSession(t, 'unacted', 'started', {}, { configRead: () => ({ result: { config: {} } }) });
  await applySelection(session, 'approval_policy', 'never');
  const before = { spawned: harness.sessions.length, killed: harness.sessions[0]!.killed(), updates: sent(harness.sessions, 'thread/settings/update').length };
  await runTurn(session, 'unacted-2');

  assert.deepEqual({ before, spawned: harness.sessions.length, policy: sent(harness.sessions, 'turn/start').at(-1)?.approvalPolicy },
    { before: { spawned: 1, killed: false, updates: 0 }, spawned: 1, policy: 'never' });
});

test('a sandbox mode, which only an opening carries, opens the next turn in a new Codex, restoring nothing before', async (t) => {
  const { harness, session } = await scriptedSession(t, 'sandbox-opening', 'started', {}, { configRead: () => ({ result: { config: {} } }) });
  await applySelection(session, 'sandbox_mode', 'workspace-write');
  const killed = harness.sessions[0]!.killed();
  await runTurn(session, 'sandbox-opening-2');

  assert.deepEqual({
    killed, spawned: harness.sessions.length, updates: sent(harness.sessions, 'thread/settings/update'),
    resumed: sent([harness.sessions[1]!], 'thread/resume').map(({ sandbox }) => sandbox),
  }, { killed: false, spawned: 2, updates: [], resumed: ['workspace-write'] });
});

test('a sandbox mode whose opening Codex refuses is dropped: the session shows its intent again and the next opening does not carry it', async (t) => {
  const { harness, session } = await scriptedSession(t, 'sandbox-refused', 'started', {}, {
    configRead: () => ({ result: { config: {} } }),
    resumeError: (count) => count === 1 ? { code: -32600, message: 'Invalid request: sandbox not allowed' } : undefined,
  });
  await applySelection(session, 'sandbox_mode', 'workspace-write');
  await assert.rejects(runTurn(session, 'sandbox-refused-2'));
  const after = await shown(session, 'sandbox_mode');
  await runTurn(session, 'sandbox-refused-3');

  assert.deepEqual({ after, resumed: sent(harness.sessions, 'thread/resume').map(({ sandbox }) => sandbox ?? null) },
    { after: 'codex-default', resumed: ['workspace-write', null] });
});
