// ------------------------------------------------------------------------------------------------
//                cleanupOwner.test.ts - The one cleanup owner's order and retries, under fake time (checklist 7)
// ------------------------------------------------------------------------------------------------
// Every close and disposal enters through this owner (tests/cleanupOwnerCensus.test.ts). A call joins an attempt under way
// before its input is checked; otherwise its deadline is armed before the attempt is published and before the stop's
// listeners run, so their time counts against it; a reentrant call joins; a failed attempt is owed and the next call starts
// another; a completed one is not started again unless cleanup is owed since.

import assert from 'node:assert/strict';
import test from 'node:test';

import { createClaudeCodeCleanupOwner } from '../src/node/session/cleanup.js';
import type { ClaudeCodeCleanup } from '../src/node/session/core.js';

const COMPLETED: ClaudeCodeCleanup = { cleanup: 'completed' };
const held = () => new Promise<ClaudeCodeCleanup>(() => undefined);

test('a call returns by the deadline armed as it entered: the stop\'s listeners count against it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const owner = createClaudeCodeCleanupOwner({ deadlineMs: () => 100, run: held, begin: () => t.mock.timers.tick(60) });
  let returned: number | undefined;
  void owner.call().then(() => { returned = Date.now(); });
  for (let at = 60; at < 100; at += 1) {
    await Promise.resolve();
    assert.equal(returned, undefined, `not returned at ${at}`);
    t.mock.timers.tick(1);
  }
  await new Promise<void>((resolve) => { setImmediate(resolve); });
  assert.equal(returned, 100);
});

test('a call joins the attempt under way before its input is checked, and a reentrant one joins too', async () => {
  let runs = 0;
  let finish!: (outcome: ClaudeCodeCleanup) => void;
  let reentered: Promise<ClaudeCodeCleanup> | undefined;
  const owner = createClaudeCodeCleanupOwner<string>({
    deadlineMs: () => 10_000,
    validate: (input) => { if (input === 'refused') throw new Error('refused'); },
    run: () => { runs += 1; return new Promise((resolve) => { finish = resolve; }); },
    begin: () => { reentered ??= owner.call('refused'); },
  });
  await assert.rejects(owner.call('refused'), /refused/u, 'with nothing under way, the input is checked first');
  reentered = undefined;
  const first = owner.call('accepted');
  const joined = owner.call('refused');
  await Promise.resolve();
  finish(COMPLETED);
  assert.deepEqual(await Promise.all([first, joined, reentered]), [COMPLETED, COMPLETED, COMPLETED]);
  assert.equal(runs, 1);
});

test('a failed or owed attempt is retried by the next call; a completed one only once cleanup is owed again', async () => {
  const outcomes: (ClaudeCodeCleanup | Error)[] = [new Error('a step failed'), { cleanup: 'owed' }, COMPLETED, COMPLETED];
  let runs = 0;
  let owes = false;
  const failed: unknown[] = [];
  const owner = createClaudeCodeCleanupOwner({
    deadlineMs: () => 10_000, begin: () => undefined, owes: () => owes, failed: (error) => failed.push(error),
    run: async () => { const outcome = outcomes[runs++]!; if (outcome instanceof Error) throw outcome; return outcome; },
  });
  assert.deepEqual(await owner.call(), { cleanup: 'owed' }, 'a failed attempt is owed');
  assert.equal(failed.length, 1);
  assert.deepEqual(await owner.call(), { cleanup: 'owed' });
  assert.deepEqual(await owner.call(), COMPLETED);
  assert.deepEqual(await owner.call(), COMPLETED);
  assert.equal(runs, 3, 'nothing follows a completed attempt');
  owes = true;
  assert.deepEqual(await owner.attempt(), COMPLETED);
  assert.equal(runs, 4, 'cleanup owed again starts the next');
});
