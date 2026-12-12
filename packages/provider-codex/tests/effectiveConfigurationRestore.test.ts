// ------------------------------------------------------------------------------------------------
//                effectiveConfigurationRestore.test.ts - Returning a Codex setting to Codex default - Dependencies: recorded app-server
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  applySelection,
  codexInstance,
  continueSession,
  FRESH_THREAD_SETTINGS,
  lastParams,
  openSession,
  runTurn,
  warnings,
} from './support/effectiveConfigurationInstance.js';
import { codexCatalogConfiguration } from './support/testConfiguration.js';
import type { CodexAppServerRequest } from '../src/node/protocol.js';

/** What each `thread/settings/update` sent besides its thread. */
const updates = (requests: readonly CodexAppServerRequest[]) => requests.flatMap(({ method, params }) => {
  if (method !== 'thread/settings/update') return [];
  const { threadId: _threadId, ...sent } = params ?? {};
  return [sent];
});

test('returning to Codex default after an override sends the value Codex resolved for the thread back', async (t) => {
  const fixture = await codexInstance(t, 'unset');
  const session = await openSession(fixture, codexCatalogConfiguration(fixture.catalog, 'codex-effective'), 'restore');
  t.after(() => session.close({ reason: 'other' }));
  await runTurn(session, 'restore-1');
  await applySelection(session, 'approval_policy', 'never');
  await runTurn(session, 'restore-2');
  // The selection rides on the next turn: no new Codex, no resume.
  assert.equal(fixture.requests.filter(({ method }) => method === 'thread/resume').length, 0);
  assert.equal(lastParams(fixture.requests, 'turn/start').approvalPolicy, 'never');

  await applySelection(session, 'approval_policy', 'codex-default');
  await runTurn(session, 'restore-3');
  // The next turn sends Codex's own value back; nothing acted on the selection before it.
  assert.deepEqual(updates(fixture.requests), []);
  assert.equal(lastParams(fixture.requests, 'turn/start').approvalPolicy, 'on-request');
  assert.equal(lastParams(fixture.requests, 'turn/start').model, undefined);
});

test("after a resume or fork, Codex default returns Codex's own model, not the one an earlier session chose", async (t) => {
  for (const continuation of ['resume', 'fork'] as const) {
    await t.test(continuation, async (t) => {
      const fixture = await codexInstance(t, 'unset');
      const chosen = codexCatalogConfiguration(fixture.catalog, 'codex-effective', { model: 'gpt-5.5' });
      const source = await openSession(fixture, chosen, 'source');
      await runTurn(source, 'source-turn');
      await source.close({ reason: 'other' });
      const session = await continueSession(fixture, continuation, chosen, continuation);
      t.after(() => session.close({ reason: 'other' }));
      await runTurn(session, `${continuation}-1`);
      assert.equal(lastParams(fixture.requests, 'turn/start').model, 'gpt-5.5');

      await applySelection(session, 'model', 'codex-default');
      await runTurn(session, `${continuation}-2`);
      // The source's close returned its thread; the next turn sends Codex's own model back.
      assert.deepEqual(updates(fixture.requests), [{ model: 'gpt-6.1-sol' }]);
      assert.equal(lastParams(fixture.requests, 'turn/start').model, 'gpt-6.1-sol');
    });
  }
});

test("after a resume that sent a permission setting, Codex default never guesses Codex's own from config.toml: the turn says the thread keeps its value", async (t) => {
  for (const [recordedCase, chosen, kept] of [['neverReadOnly', 'on-request', 'On request'], ['unset', 'never', 'Never']] as const) {
    await t.test(recordedCase, async (t) => {
      const fixture = await codexInstance(t, recordedCase);
      const configuration = codexCatalogConfiguration(fixture.catalog, 'codex-effective', { approval_policy: chosen });
      const source = await openSession(fixture, configuration, 'source');
      await runTurn(source, 'source-turn');
      await source.close({ reason: 'other' });
      const session = await continueSession(fixture, 'resume', configuration, 'resumed');
      t.after(() => session.close({ reason: 'other' }));
      await runTurn(session, 'resumed-1');

      await applySelection(session, 'approval_policy', 'codex-default');
      const events = await runTurn(session, 'resumed-2');
      // The source created the thread with the policy and the resume sent it, so neither close nor change returns
      // anything; Codex bound its configuration when the source created the thread, so config.toml now is no answer.
      // No selection starts a new Codex: the last resume is the session's own, which carried the choice.
      assert.deepEqual(updates(fixture.requests), []);
      assert.equal(lastParams(fixture.requests, 'thread/resume').approvalPolicy, chosen);
      assert.equal(lastParams(fixture.requests, 'turn/start').approvalPolicy, undefined);
      assert.deepEqual(warnings(events), [['codex_default_not_restored',
        `Codex's own approval policy for this thread is unknown, so the thread keeps ${kept} until another value is chosen.`]]);
      assert.deepEqual(warnings(await runTurn(session, 'resumed-3')), []);
    });
  }
});

test('returning effort to Codex default returns an effort the next chosen model supports', async (t) => {
  const fixture = await codexInstance(t, 'unset', { ...FRESH_THREAD_SETTINGS, reasoningEffort: 'ultra' });
  const session = await openSession(fixture, codexCatalogConfiguration(fixture.catalog, 'codex-effective', {
    reasoning_effort: 'high',
  }), 'effort');
  t.after(() => session.close({ reason: 'other' }));
  await runTurn(session, 'effort-1');
  await applySelection(session, 'model', 'gpt-5.5');
  await applySelection(session, 'reasoning_effort', 'codex-default');
  await runTurn(session, 'effort-2');
  // The effort Codex created the thread with, 'ultra', is not one gpt-5.5 lists, so Codex default sends that model's
  // default with it; the selections waited for the turn.
  assert.deepEqual(updates(fixture.requests), []);
  const turnStart = lastParams(fixture.requests, 'turn/start');
  assert.deepEqual([turnStart.model, turnStart.effort], ['gpt-5.5', 'medium']);
});
