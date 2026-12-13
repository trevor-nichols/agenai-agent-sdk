// ------------------------------------------------------------------------------------------------
//                settingsRestoreFound.test.ts - Closing returns only what moved from where the session found its thread - Dependencies: settingsRestoreCodex
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { CREATED_THREAD, restoreSession } from './support/settingsRestoreCodex.js';

/** The session's own Codex configuration: Codex default's values, never where the session found the thread. */
const CONFIG = { model: 'gpt-5.4', model_reasoning_effort: 'low', approval_policy: 'untrusted', approvals_reviewer: 'user', default_permissions: ':workspace' };
/** What an earlier session left on a thread this session resumes. */
const LEFT = { ...CREATED_THREAD, approvalPolicy: 'on-failure', model: 'gpt-5.2' };

// ------------------------------------------------------------------------------------------------
//                A Thread The Session Created
// ------------------------------------------------------------------------------------------------

test('a thread the session created keeps the settings it was created with: closing sends nothing and says nothing', async (t) => {
  const script = { thread: { ...CREATED_THREAD }, config: CONFIG };
  const session = await restoreSession(t, 'start', { approval_policy: 'never', approvals_reviewer: 'auto_review', sandbox_mode: 'workspace-write' }, script);
  await session.turn();
  await session.close();
  assert.deepEqual(session.updates(), [[]]);
  assert.deepEqual(session.reasons(), []);
  assert.deepEqual(script.thread, { ...CREATED_THREAD, approvalPolicy: 'never', approvalsReviewer: 'auto_review', sandbox: 'workspaceWrite', activePermissionProfile: null });
});

test('a setting a configuration change moved on a thread the session created returns, at close, to the value it was created with', async (t) => {
  const script = { thread: { ...CREATED_THREAD }, config: CONFIG };
  const session = await restoreSession(t, 'start', { approval_policy: 'never' }, script);
  await session.turn();
  await session.choose('approval_policy', 'on-request');
  await session.turn();
  await session.close();
  // The selection rode on the next turn in the same process; the close returns what it moved.
  assert.deepEqual(session.updates(), [[{ approvalPolicy: 'never' }]]);
  assert.deepEqual(session.reasons(), []);
  assert.deepEqual(script.thread, { ...CREATED_THREAD, approvalPolicy: 'never' });
});

test('a configuration change starts no new Codex, so the one close returns what moved before it and after', async (t) => {
  const script = { thread: { ...CREATED_THREAD }, config: CONFIG };
  const session = await restoreSession(t, 'start', { model: 'gpt-5.5' }, script);
  await session.turn();
  await session.choose('approval_policy', 'never');
  await session.turn();
  await session.close();
  assert.deepEqual(session.updates(), [[{ model: 'gpt-6.1-sol', approvalPolicy: 'on-request' }]]);
  assert.deepEqual(session.reasons(), []);
  assert.deepEqual(script.thread, CREATED_THREAD);
});

// ------------------------------------------------------------------------------------------------
//                A Thread The Session Resumed
// ------------------------------------------------------------------------------------------------

test('a setting its resume sent says it stays only once it moved, since the value the resume replaced is unknown', async (t) => {
  await t.test('unmoved', async (child) => {
    const script = { thread: { ...LEFT }, config: CONFIG };
    const session = await restoreSession(child, 'resume', { approval_policy: 'never' }, script);
    await session.turn();
    await session.close();
    assert.deepEqual(session.updates(), [[]]);
    assert.deepEqual(session.reasons(), []);
    assert.deepEqual(script.thread, { ...LEFT, approvalPolicy: 'never' });
  });
  await t.test('moved', async (child) => {
    const script = { thread: { ...LEFT }, config: CONFIG };
    const session = await restoreSession(child, 'resume', { approval_policy: 'never' }, script);
    await session.turn();
    await session.choose('approval_policy', 'on-request');
    await session.turn();
    await session.close();
    assert.deepEqual(session.updates(), [[]]);
    assert.deepEqual(session.reasons().filter((reason) => reason.startsWith('codex_settings_')), ['codex_settings_not_restored']);
    assert.deepEqual(script.thread, { ...LEFT, approvalPolicy: 'on-request' });
  });
});

test('a setting its resume did not send returns to the value Codex resolved for it when the thread resumed', async (t) => {
  const script = { thread: { ...LEFT }, config: CONFIG };
  const session = await restoreSession(t, 'resume', { model: 'gpt-5.5' }, script);
  await session.turn();
  await session.close();
  assert.deepEqual(session.updates(), [[{ model: 'gpt-5.2' }]]);
  assert.deepEqual(session.reasons(), []);
  assert.deepEqual(script.thread, LEFT);
});

test("Codex default on a resumed thread returns the model Codex resumed it with, never the configured one", async (t) => {
  const script = { thread: { ...LEFT }, config: CONFIG };
  const session = await restoreSession(t, 'resume', { model: 'gpt-5.5' }, script);
  await session.turn();
  await session.choose('model', 'codex-default');
  await session.turn();
  assert.equal(script.thread.model, LEFT.model);
  await session.close();
  // The turn returned the thread to the model it was found with, so the close has nothing left to return.
  assert.deepEqual(session.updates(), [[]]);
  assert.deepEqual(session.reasons(), []);
  assert.deepEqual(script.thread, LEFT);
});
