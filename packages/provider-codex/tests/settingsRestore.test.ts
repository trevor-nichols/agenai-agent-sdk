// ------------------------------------------------------------------------------------------------
//                settingsRestore.test.ts - A closing session returns its thread's moved settings, bounded - Dependencies: settingsRestoreCodex
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { CREATED_THREAD, REQUEST_TIMEOUT_MS, restoreSession, type RestoreCodexScript } from './support/settingsRestoreCodex.js';

const UNKNOWN_UPDATE = { code: -32600, message: 'Invalid request: unknown variant `thread/settings/update`, expected one of `initialize`, `thread/start`, `turn/start`' };
/** Settings a turn sends after Codex created the thread with its own. */
const MOVED = { model: 'gpt-5.5', reasoning_effort: 'high' };

// ------------------------------------------------------------------------------------------------
//                Returned At Close
// ------------------------------------------------------------------------------------------------

test('closing returns every setting that moved since the session created the thread, in one request before Codex closes', async (t) => {
  const script = { thread: { ...CREATED_THREAD } };
  const session = await restoreSession(t, 'start', { ...MOVED, approval_policy: 'never', approvals_reviewer: 'auto_review', permission_profile: ':workspace' }, script);
  await session.turn();
  await session.close();
  assert.deepEqual(session.updates(), [[{ model: 'gpt-6.1-sol', effort: 'medium' }]]);
  assert.equal(session.lastMethod(), 'thread/settings/update');
  assert.equal(session.harness.sessions[0]?.killed(), true);
  assert.deepEqual(session.reasons(), []);
  assert.deepEqual(script.thread, { ...CREATED_THREAD, approvalPolicy: 'never', approvalsReviewer: 'auto_review', activePermissionProfile: ':workspace', sandbox: 'workspaceWrite' });
});

test('a session that changed nothing sends nothing when it closes', async (t) => {
  const session = await restoreSession(t, 'start', {}, { thread: { ...CREATED_THREAD } });
  await session.turn();
  await session.close();
  assert.deepEqual(session.updates(), [[]]);
  assert.deepEqual(session.reasons(), []);
});

test('a thread found with no effort of its own returns to the default effort of the model it runs once the others return', async (t) => {
  // Codex 0.167.2 takes `effort: null` as no change, so the nearest return is that model's default effort.
  for (const [chosen, update] of [[MOVED, { model: 'gpt-6.1-sol', effort: 'low' }], [{ reasoning_effort: 'xhigh' }, { effort: 'low' }]] as const) {
    await t.test(Object.keys(chosen).join(' and '), async (child) => {
      const script = { thread: { ...CREATED_THREAD, reasoningEffort: null } };
      const session = await restoreSession(child, 'start', chosen, script);
      await session.turn();
      await session.close();
      assert.deepEqual(session.updates(), [[update]]);
      assert.deepEqual(session.reasons(), []);
      assert.deepEqual(script.thread, { ...CREATED_THREAD, reasoningEffort: 'low' });
    });
  }
});

test('a moved sandbox mode returns through the profile the thread was found with, never with a sandbox', async (t) => {
  await t.test('found with a profile', async (child) => {
    const script = { thread: { ...CREATED_THREAD } };
    const session = await restoreSession(child, 'start', {}, script);
    await session.turn();
    await session.choose('sandbox_mode', 'workspace-write');
    await session.turn();
    await session.close();
    assert.deepEqual(session.updates(), [[], [{ permissions: ':read-only' }]]);
    assert.deepEqual(session.reasons(), []);
    assert.deepEqual(script.thread, CREATED_THREAD);
  });
  await t.test('found without one', async (child) => {
    const script = { thread: { ...CREATED_THREAD } };
    const session = await restoreSession(child, 'start', { sandbox_mode: 'workspace-write' }, script);
    await session.turn();
    await session.choose('sandbox_mode', 'danger-full-access');
    await session.turn();
    await session.close();
    assert.deepEqual(session.updates(), [[], []]);
    assert.deepEqual(session.reasons(), ['codex_settings_not_restored']);
    assert.deepEqual(script.thread, { ...CREATED_THREAD, sandbox: 'dangerFullAccess', activePermissionProfile: null });
  });
});

// ------------------------------------------------------------------------------------------------
//                When Codex Does Not Take Them Back
// ------------------------------------------------------------------------------------------------

test("a close waits for Codex's answer no longer than the request timeout, says the restore is unconfirmed, then closes Codex and says the settings may stay", async (t) => {
  const session = await restoreSession(t, 'start', MOVED, { thread: { ...CREATED_THREAD }, update: 'silent' });
  await session.turn();
  const startedAt = Date.now();
  await session.close();
  const closedInMs = Date.now() - startedAt;
  assert.equal(session.updates()[0]?.length, 1);
  assert.ok(closedInMs < REQUEST_TIMEOUT_MS + 2_000, `closed in ${closedInMs} ms`);
  assert.equal(session.harness.sessions[0]?.killed(), true);
  // At the deadline the answer is still owed; Codex's exit settles the call unanswered, so the settings may stay.
  assert.deepEqual(session.reasons().filter((reason) => reason.startsWith('codex_settings_')), ['codex_settings_restore_unconfirmed']);
});

test('a Codex without thread/settings/update, or refusing it, closes at once and the close says the settings stay', async (t) => {
  const answers: readonly (readonly [string, RestoreCodexScript['update']])[] = [
    ['unoffered', UNKNOWN_UPDATE], ['refused', { code: -32602, message: 'Invalid params: the thread is not loaded.' }],
  ];
  for (const [name, update] of answers) {
    await t.test(name, async (child) => {
      const session = await restoreSession(child, 'start', MOVED, { thread: { ...CREATED_THREAD }, update });
      await session.turn();
      await session.close();
      assert.equal(session.updates()[0]?.length, 1);
      assert.equal(session.harness.sessions[0]?.killed(), true);
      assert.deepEqual(session.reasons(), ['codex_settings_not_restored']);
    });
  }
});
