// ------------------------------------------------------------------------------------------------
//                signOutSettlement.test.ts - Every sign-out caller waits on one shared settlement
// ------------------------------------------------------------------------------------------------
// Joined sign-out callers share the account read, dispatch and read-back. Each leaves independently.

import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import type { SdkAuthStatus } from '@cursor/sdk';
import { createCursorProviderDriver, type CursorProviderOptions, type CursorSdkModule } from '../src/node/index.js';
import { createScriptedCursorSdk } from '../src/testing/index.js';
import { definition, open } from './support.js';
import { compatibility } from './support/recordings.js';

async function pending(work: Promise<unknown>) {
  let settled = false;
  void work.then(() => { settled = true; }, () => { settled = true; });
  for (let round = 0; round < 20 && !settled; round++) await tick();
  return settled ? 'settled' : 'pending';
}

// A signed-in account whose status reads and logout Cursor answers when the test lets it: `reads`
// holds each status read until released, and `logout` holds Cursor's logout the same way.
async function account(route: 'driver' | 'registry' = 'registry', resetReadBack = false) {
  const sdk = createScriptedCursorSdk(compatibility);
  let status: SdkAuthStatus = { status: 'logged-in', backendUrl: 'https://api2.cursor.sh', apiKeyExpiresAtMs: Date.now() + 120_000 };
  const reads: PromiseWithResolvers<void>[] = [];
  const logouts: PromiseWithResolvers<void>[] = [];
  let holdReads = false;
  let holdLogout = false;
  const diagnostics: string[] = [];
  const port: CursorSdkModule = { ...sdk, getDefaultSdkAuthPath: () => '/tmp/cursor-scripted-auth-settlement/auth.json',
    Cursor: { ...sdk.Cursor, auth: {
      async status() {
        if (holdReads) { const read = Promise.withResolvers<void>(); reads.push(read); await read.promise; }
        if (resetReadBack && status.status === 'logged-out') {
          throw Object.assign(new Error('Fixture read-back reset'), { code: 'ECONNRESET' });
        }
        return status;
      },
      async login() { throw new Error('This test signs out only.'); },
      async logout() {
        if (holdLogout) { const logout = Promise.withResolvers<void>(); logouts.push(logout); await logout.promise; }
        status = { status: 'logged-out' };
      },
    } } };
  const options: CursorProviderOptions = { credentials: 'harness-login', sdk: async () => port,
    onDiagnostic({ reasonCode, fieldPath }) { diagnostics.push(fieldPath === undefined ? reasonCode : `${reasonCode} ${fieldPath}`); } };
  const { registry, instance } = route === 'registry' ? await open(options)
    : { registry: undefined, instance: await createCursorProviderDriver(options).materialize(definition) };
  const auth = instance.adapter.authentication;
  if (auth.kind !== 'supported' || !auth.signOut) throw new Error('sign-out required');
  return {
    signOut: (signal?: AbortSignal) => Promise.resolve(auth.signOut!(signal ? { signal } : undefined)),
    holdReads(hold: boolean) { holdReads = hold; }, holdLogout(hold: boolean) { holdLogout = hold; },
    reads, logouts, get logoutsSent() { return logouts.length; }, get signedOut() { return status.status === 'logged-out'; },
    late: () => diagnostics.filter((code) => code.startsWith('cursor_unawaited_')),
    dispose: () => (registry ?? instance).dispose(),
  };
}

for (const route of ['driver', 'registry'] as const) {
  test(`${route} two joined sign-outs both receive the outcome after an applied logout and a reset read-back`, async () => {
    const held = await account(route, true);
    try {
      held.holdLogout(true);
      const first = held.signOut(new AbortController().signal);
      assert.equal(await pending(first), 'pending');
      assert.equal(held.logoutsSent, 1);
      const second = held.signOut(new AbortController().signal);
      assert.equal(await pending(second), 'pending');
      held.logouts[0]!.resolve();
      assert.deepEqual(await Promise.all([first, second]), [{ status: 'accepted' }, { status: 'accepted' }]);
      assert.equal(held.logoutsSent, 1);
      assert.equal(held.signedOut, true);
    } finally {
      held.logouts.forEach(logout => logout.resolve());
      await held.dispose();
    }
    assert.deepEqual(held.late(), []);
  });
}

test('a departing caller awaits the preflight decision while another caller still wants the logout', async () => {
  const held = await account();
  try {
    held.holdReads(true);
    const first = held.signOut();
    const controller = new AbortController();
    const second = held.signOut(controller.signal);
    controller.abort();
    assert.equal(await pending(second), 'pending');
    held.holdReads(false);
    held.reads.forEach((read) => read.resolve());
    assert.deepEqual(await first, { status: 'completed' });
    assert.deepEqual(await second, { status: 'accepted' });
    assert(held.signedOut);
    // One application caller still received the settlement.
    assert.deepEqual(held.late(), []);
  } finally { await held.dispose(); }
});

test('a joined caller that never aborts gets Cursor\'s answer when the first caller leaves', async () => {
  const held = await account();
  try {
    held.holdLogout(true);
    const controller = new AbortController();
    const first = held.signOut(controller.signal);
    for (let round = 0; round < 20 && !held.logouts.length; round++) await tick();
    const second = held.signOut();
    controller.abort();
    assert.deepEqual(await first, { status: 'accepted' });
    assert.equal(await pending(second), 'pending');
    held.logouts.forEach((logout) => logout.resolve());
    assert.deepEqual(await second, { status: 'completed' });
    assert.deepEqual(held.late(), []);
  } finally { await held.dispose(); }
});

// Review 54 A's class: the caller was waiting when Cursor answered, and leaves before its receipt, during the read-back.
for (const route of ['driver', 'registry'] as const) {
  test(`${route} the read-back after a logout Cursor answered ends at its caller's abort, which is owed the outcome once`, async () => {
    const held = await account(route);
    try {
      held.holdLogout(true);
      const controller = new AbortController();
      const signingOut = held.signOut(controller.signal);
      for (let round = 0; round < 20 && !held.logouts.length; round++) await tick();
      held.holdReads(true);
      held.logouts.forEach((logout) => logout.resolve());
      for (let round = 0; round < 20 && !held.reads.length; round++) await tick();
      assert(held.signedOut);
      assert.equal(held.reads.length, 1);
      assert.deepEqual(held.late(), []);
      controller.abort();
      assert.equal(await pending(signingOut), 'settled');
      assert.deepEqual(await signingOut, { status: 'accepted' });
      for (let round = 0; round < 20 && !held.late().length; round++) await tick();
      assert.deepEqual(held.late(), ['cursor_unawaited_call_completed auth.logout']);
      held.holdReads(false);
      held.reads.forEach((read) => read.resolve());
      for (let round = 0; round < 5; round++) await tick();
      assert.deepEqual(held.late(), ['cursor_unawaited_call_completed auth.logout']);
    } finally { await held.dispose(); }
  });
}

test('both callers leaving after the logout is sent report its outcome once', async () => {
  const held = await account();
  try {
    held.holdLogout(true);
    const [one, two] = [new AbortController(), new AbortController()];
    const first = held.signOut(one.signal);
    for (let round = 0; round < 20 && !held.logouts.length; round++) await tick();
    const second = held.signOut(two.signal);
    one.abort();
    two.abort();
    assert.deepEqual([await first, await second], [{ status: 'accepted' }, { status: 'accepted' }]);
    held.logouts.forEach((logout) => logout.resolve());
    for (let round = 0; round < 20 && !held.late().length; round++) await tick();
    for (let round = 0; round < 5; round++) await tick();
    assert.deepEqual(held.late(), ['cursor_unawaited_call_completed auth.logout']);
    assert.equal(held.logoutsSent, 1);
  } finally { await held.dispose(); }
});

test('the last caller leaving before the logout is sent cancels it, and a later sign-out starts afresh', async () => {
  const held = await account();
  try {
    held.holdReads(true);
    held.holdLogout(true);
    const controller = new AbortController();
    const first = held.signOut(controller.signal);
    for (let round = 0; round < 20 && !held.reads.length; round++) await tick();
    controller.abort();
    assert.deepEqual(await first, { status: 'canceled' });
    const withdrawing = new AbortController();
    const retry = held.signOut(withdrawing.signal);
    withdrawing.abort();
    assert.equal(await pending(retry), 'settled');
    assert.deepEqual(await retry, { status: 'canceled' });
    const later = held.signOut();
    held.holdReads(false);
    held.reads.forEach((read) => read.resolve());
    for (let round = 0; round < 20 && !held.logouts.length; round++) await tick();
    assert.equal(held.logoutsSent, 1, 'only the later sign-out sends the logout');
    held.logouts.forEach((logout) => logout.resolve());
    assert.deepEqual(await later, { status: 'completed' });
    assert.deepEqual(held.late(), []);
  } finally { await held.dispose(); }
});
