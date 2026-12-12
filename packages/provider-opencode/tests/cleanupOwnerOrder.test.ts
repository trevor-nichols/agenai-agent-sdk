// ------------------------------------------------------------------------------------------------
//                cleanupOwnerOrder.test.ts - Review 34 A: the owner registers work before its listeners, joins before it validates, watches its deadline from arming
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test, { mock } from 'node:test';
import { createOpenCodeCleanupOwner } from '../src/node/cleanupOwner.js';
import { drivePublic, PUBLIC_DEADLINES } from './support/disposalPublic.js';

test('the owner registers work before a work-mode stop listener reenters with another reason', async () => {
  const sequence: string[] = [];
  let reentered: Promise<void> | undefined;
  let aliveWhenAnnounced = false;
  const controller = new AbortController();
  const owner = createOpenCodeCleanupOwner({
    join: 'work',
    announce(reason) {
      if (controller.signal.aborted) return;
      controller.abort(reason);
      sequence.push('first listener returned');
    },
    start() { sequence.push('work started'); return { done: Promise.resolve() }; },
  });
  controller.signal.addEventListener('abort', () => {
    aliveWhenAnnounced = owner.work() !== undefined;
    reentered = owner.attempt('second');
  });
  await owner.attempt('first');
  await reentered;
  assert.deepEqual({ aliveWhenAnnounced, reason: controller.signal.reason, sequence },
    { aliveWhenAnnounced: true, reason: 'first', sequence: ['first listener returned', 'work started'] });
});

test('an already-active cleanup attempt is joined before validating the second caller', async () => {
  const work = Promise.withResolvers<void>();
  const caller: { signal?: AbortSignal } = {};
  const owner = createOpenCodeCleanupOwner({
    join: 'attempt',
    validate: () => caller.signal?.throwIfAborted(),
    start: () => ({ done: work.promise }),
  });
  const first = owner.attempt('first caller');
  caller.signal = AbortSignal.abort(new Error('second caller already canceled'));
  try {
    assert.equal(owner.attempt('second caller'), first);
  } finally {
    work.resolve();
    await first;
  }
});

test('both public disposals report expiry when a synchronous stop listener consumes the whole budget', { timeout: 20000 }, async () => {
  const returnsBeforeAnswer: [string, string][] = [];
  const trace: unknown[] = [];
  let answered = false;
  let clockAdvanced = false;
  await drivePublic('never', ['reenter-dispose', 'answer'], (event) => {
    if (event.type !== 'quiet') trace.push(event);
    if (event.type === 'asked' && event.call === 'close from its abort' && !clockAdvanced) {
      clockAdvanced = true;
      mock.timers.tick(PUBLIC_DEADLINES.dispose);
    }
    if (event.type === 'step' && event.step === 'answer') answered = true;
    if (event.type === 'returned' && event.call.startsWith('dispose') && !answered) {
      returnsBeforeAnswer.push([event.call, event.outcome]);
    }
  });
  assert.equal(clockAdvanced, true);
  assert.equal(returnsBeforeAnswer.length, 2, JSON.stringify({returnsBeforeAnswer, trace}));
  assert.ok(returnsBeforeAnswer.every(([, outcome]) => outcome === 'opencode_instance_dispose_deadline_exceeded'),
    JSON.stringify({returnsBeforeAnswer, trace}));
});
