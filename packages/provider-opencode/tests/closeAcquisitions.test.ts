// ------------------------------------------------------------------------------------------------
//                closeAcquisitions.test.ts - Close ends every OpenCode start a session's work began: none runs once it resolves (item 7, review 35 A)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { collectOpenCodeTurn, createOpenCodeHarness, openCodeSelectedConfiguration, openCodeTurn, until } from './support/harness.js';
import { fetchGate, invoke, LIMITS, outcome, RECORDED, selection, writes, type SceneHarness } from './support/lifecycleScene.js';
import { alive } from './support/processes.js';

const TERRA = openCodeSelectedConfiguration([{ key: 'model', optionId: 'openai/gpt-6.1-terra' }]);
const models = (entries: readonly Readonly<Record<string, any>>[]) => entries.map((entry) => entry.body.model.id);
const launched = (harness: Pick<SceneHarness, 'requests'>) => harness.requests().filter((entry) => entry.kind === 'launch').map((entry) => entry.pid as number);

/** A spawned session whose first server exited once idle after a turn, the next start's handshake held at the gate. */
async function exitedServer(configuration = openCodeSelectedConfiguration()) {
  const diagnostics: string[] = [];
  const gate = fetchGate((pathname) => pathname === '/api/info');
  const harness = await createOpenCodeHarness({ ...RECORDED, exitWhenIdleMs: 65 } as never, { options: { limits: LIMITS, fetch: gate.fetch,
    onDiagnostic: (item) => diagnostics.push(item.reasonCode) } });
  const session = await harness.resumeSession(configuration);
  assert.equal(outcome(await collectOpenCodeTurn(session, openCodeTurn('Initial'))), 'completed');
  await until(() => diagnostics.includes('opencode_process_exited'), 'the first server exited');
  gate.arm();
  return { harness, session, gate, diagnostics };
}

test('close during the replacement a compaction starts on a spawned server sends no compaction, puts the model back and, resolved, leaves no '
  + 'OpenCode running', { timeout: 15_000 }, async () => {
  const { harness, session, gate, diagnostics } = await exitedServer(TERRA);
  try {
    const compaction = invoke(session, 'compact-session').catch((error: Error) => error);
    await gate.entered;
    const closing = session.close({ reason: 'idle' });
    gate.release();
    await closing;
    const running = launched(harness).filter(alive);
    await compaction;
    assert.ok(launched(harness).length >= 2, 'the compaction started a replacement');
    assert.deepEqual({ compactions: writes(harness, /\/compact$/u).length, models: models(writes(harness, /\/model$/u)),
      notRestored: diagnostics.includes('opencode_settings_not_restored'), running },
    { compactions: 0, models: ['gpt-6.1-terra', 'gpt-6.1-sol'], notRestored: false, running: [] });
  } finally {
    gate.release();
    await harness.dispose();
  }
});

test('close while a selection starts a replacement on a spawned server, with nothing to put back, ends that start: resolved, it leaves no '
  + 'OpenCode running, and the selection fails closed', { timeout: 15_000 }, async () => {
  const { harness, session, gate } = await exitedServer();
  try {
    const selected = selection(session, 'agent', 'triage');
    await gate.entered;
    const closing = session.close({ reason: 'idle' });
    setTimeout(() => gate.release(), 100);
    await closing;
    const running = launched(harness).filter(alive);
    const result = await selected;
    assert.deepEqual({ launched: launched(harness).length, running, agents: writes(harness, /\/agent$/u).length, status: result.status, code: result.error?.code },
      { launched: 2, running: [], agents: 0, status: 'failed', code: 'opencode_provider_session_closed' });
  } finally {
    gate.release();
    await harness.dispose();
  }
});
