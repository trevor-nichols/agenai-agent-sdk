// ------------------------------------------------------------------------------------------------
//                closeReach.test.ts - Close reaches OpenCode again until its deadline, which alone ends the trying (item 7, review 27 A)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { createOpenCodeCloseReach } from '../src/node/closeReach.js';
import type { OpenCodeMaterializationRuntime } from '../src/node/materializationRuntime.js';
import { OpenCodeTransportError } from '../src/node/transport/client.js';

const runtime = (ensureStarted: () => Promise<unknown>, current?: unknown) =>
  ({ current: () => current, ensureStarted, stopCurrent: async () => undefined }) as unknown as OpenCodeMaterializationRuntime;
/** A deadline on a timer that keeps the process alive, as the session owner's does (`AbortSignal.timeout`'s does not). */
const expiring = (ms: number) => {
  const expiry = new AbortController();
  setTimeout(() => expiry.abort(new DOMException('The deadline passed.', 'TimeoutError')), ms);
  return expiry.signal;
};
const live = (refreshSettings: () => Promise<unknown>, effective: unknown = {}) =>
  ({ client: {}, effective: () => effective, refreshSettings, assertAlive: () => undefined, lost: async () => false });

test('close starts OpenCode again after starts that fail, until one reaches the session', { timeout: 5_000 }, async () => {
  const materialization = live(async () => ({ defaultAgent: 'build' }));
  let starts = 0;
  const reach = createOpenCodeCloseReach({ nativeSessionId: 'ses_close', deadline: () => expiring(3_000),
    runtime: runtime(async () => { if (++starts < 3) throw new Error('OpenCode did not start'); return materialization; }) });
  assert.equal(await reach.reach(), materialization);
  assert.equal(starts, 3);
});

test('close gives up only at its deadline: starts that keep failing are tried again until then', { timeout: 5_000 }, async () => {
  let starts = 0;
  const deadline = expiring(600);
  const reach = createOpenCodeCloseReach({ nativeSessionId: 'ses_close', deadline: () => deadline,
    runtime: runtime(async () => { starts += 1; throw new Error('OpenCode did not start'); }) });
  const asked = performance.now();
  await assert.rejects(reach.reach(), { name: 'TimeoutError' });
  const elapsed = performance.now() - asked;
  assert.ok(elapsed >= 550 && elapsed < 1_200 && starts >= 3, `${starts} starts in ${Math.round(elapsed)} ms`);
});

test('a start OpenCode refused (the session it does not hold) ends the trying at once', { timeout: 5_000 }, async () => {
  let starts = 0;
  const deadline = expiring(3_000);
  const reach = createOpenCodeCloseReach({ nativeSessionId: 'ses_close', deadline: () => deadline,
    runtime: runtime(async () => { starts += 1; throw new OpenCodeTransportError('not_found', 'session.get', { status: 404 }); }) });
  const asked = performance.now();
  await assert.rejects(reach.reach(), { name: 'OpenCodeTransportError' });
  assert.ok(starts === 1 && performance.now() - asked < 500, `${starts} starts`);
});

test('close reads OpenCode\'s catalogs again once it reached the session, and keeps the ones it had when that read fails', { timeout: 5_000 }, async () => {
  const [before, now] = [{ defaultAgent: 'build' }, { defaultAgent: 'review' }];
  for (const [refresh, expected] of [[async () => now, now], [async () => { throw new Error('unread'); }, before]] as const) {
    const materialization = live(refresh, before);
    const reach = createOpenCodeCloseReach({ runtime: runtime(async () => materialization, materialization), nativeSessionId: 'ses_close',
      deadline: () => expiring(1_000) });
    assert.equal(reach.effective(), undefined);
    assert.equal(await reach.reach(), materialization);
    assert.equal(reach.effective(), expected);
  }
});
