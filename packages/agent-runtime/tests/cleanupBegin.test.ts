import assert from 'node:assert/strict';
import test from 'node:test';

import { enterCleanupAttempt, type AgentCleanupAttemptSlot } from '../src/index.js';

test('a synchronous stop failure reaches its joined callers and a later attempt can run', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const slot: AgentCleanupAttemptSlot = { current: null };
  const failure = new Error('application stop failed');
  let joined: Promise<unknown> | undefined;
  const owner = Promise.resolve().then(() => enterCleanupAttempt(slot, {
    expired: () => undefined,
    begin() {
      joined = enterCleanupAttempt(slot, { expired: () => undefined, run: null });
      throw failure;
    },
    run() { assert.fail('work must start only after the stop succeeds'); },
  }));
  await assert.rejects(owner, (error) => error === failure);
  assert.equal(slot.current, null);
  assert.ok(joined);
  await assert.rejects(joined, (error) => error === failure);
  let attempts = 0;
  await enterCleanupAttempt(slot, { expired: () => undefined, run() { attempts++; return undefined; } });
  assert.equal(attempts, 1);
});
