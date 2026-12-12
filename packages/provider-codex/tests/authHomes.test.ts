// ------------------------------------------------------------------------------------------------
//                authHomes.test.ts - Opening, login and sign-out each act on the Codex home they use - Dependencies: authHomes
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  AUTH_NOW,
  createScriptedCodexLogin,
  isPending,
  loginError,
  outcome,
  progressOf,
  type CodexLoginAttempt,
} from './support/authLogin.js';
import { createCodexAuthenticationHomes } from '../src/node/authentication/homes.js';
import { createCodexHomes } from './support/authHomes.js';
import { codexSessionInput } from './support/codexHarness.js';

const TIMEOUT = { timeout: 5_000 };
const SHARED_HOME = '/srv/codex-homes/shared';
const OTHER_HOME = '/srv/codex-homes/other';
const SIGNED_IN_SESSION_HOME = '/srv/codex-homes/session-signed-in';
const SIGNED_OUT_SESSION_HOME = '/srv/codex-homes/session-signed-out';
const UNKNOWN_SESSION_HOME = '/srv/codex-homes/session-unknown';
const SESSION_HOMES: Readonly<Record<string, string>> = Object.freeze({
  'codex-session-in': SIGNED_IN_SESSION_HOME,
  'codex-session-out': SIGNED_OUT_SESSION_HOME,
  'codex-session-unknown': UNKNOWN_SESSION_HOME,
});

/** A refused login answers before any Codex read with its one failure, then ends. */
async function refusedAtOnce(attempt: CodexLoginAttempt) {
  const first = attempt.next();
  assert.equal(await isPending(first), false, 'The login was not refused at once.');
  return [progressOf(await first), ...(await attempt.rest()).map(progressOf)];
}

test("a session opens in its own signed-in Codex home while the instance home is signed out; a home without Codex's account is refused and released", TIMEOUT, async (t) => {
  const released: string[] = [];
  const homes = await createCodexHomes(t, {
    accounts: {
      [SHARED_HOME]: 'none', [SIGNED_IN_SESSION_HOME]: 'chatgpt', [SIGNED_OUT_SESSION_HOME]: 'none', [UNKNOWN_SESSION_HOME]: 'unknown',
    },
    instances: { 'codex-home-a': SHARED_HOME },
    options: {
      sessionHome: async ({ sessionId }) => {
        const path = SESSION_HOMES[sessionId]!;
        return { path, release: async () => { released.push(path); } };
      },
    },
  });
  const instance = homes.instance('codex-home-a');
  const readiness = await instance.checkReadiness();
  assert.equal(readiness.status, 'ready');
  assert.deepEqual((readiness.diagnostics.data as Record<string, unknown>).authentication, { route: 'harness_login', home: 'session' });

  const opening = Promise.resolve(instance.adapter.createSession(codexSessionInput(homes, { sessionId: 'codex-session-in' })));
  await assert.doesNotReject(opening);
  const session = await opening;
  // A session home's account is read, then its configuration, before its session starts.
  assert.deepEqual(homes.spawned, [
    { purpose: 'probe', home: SHARED_HOME },
    { purpose: 'probe', home: SIGNED_IN_SESSION_HOME },
    { purpose: 'probe', home: SIGNED_IN_SESSION_HOME },
    { purpose: 'session', home: SIGNED_IN_SESSION_HOME },
  ]);

  await assert.rejects(Promise.resolve(instance.adapter.createSession(codexSessionInput(homes, { sessionId: 'codex-session-out' }))),
    { message: 'codex_login_required' });
  await assert.rejects(Promise.resolve(instance.adapter.createSession(codexSessionInput(homes, { sessionId: 'codex-session-unknown' }))),
    { message: 'codex_account_unknown' });
  assert.deepEqual(released, [SIGNED_OUT_SESSION_HOME, UNKNOWN_SESSION_HOME]);
  assert.deepEqual(homes.spawned.slice(4), [
    { purpose: 'probe', home: SIGNED_OUT_SESSION_HOME },
    { purpose: 'probe', home: UNKNOWN_SESSION_HOME },
  ]);
  await session.close({ reason: 'other' });
  assert.deepEqual(released, [SIGNED_OUT_SESSION_HOME, UNKNOWN_SESSION_HOME, SIGNED_IN_SESSION_HOME]);
});

test("while Codex holds account/logout, every path of another instance on that home waits for Codex's new account or joins the sign-out; another home is untouched", TIMEOUT, async (t) => {
  const signOut = createScriptedCodexLogin({ hold: ['account/logout'] });
  const accounts: Record<string, 'chatgpt' | 'none'> = { [SHARED_HOME]: 'chatgpt', [OTHER_HOME]: 'chatgpt' };
  const homes = await createCodexHomes(t, {
    accounts,
    instances: { 'codex-home-a': SHARED_HOME, 'codex-home-b': SHARED_HOME, 'codex-home-c': OTHER_HOME },
    logins: { [SHARED_HOME]: [signOut] },
  });
  const signingOut = homes.authentication('codex-home-a').signOut!({});
  await signOut.received('account/logout');
  const probedBeforeSignOut = homes.count('probe', SHARED_HOME);

  const b = homes.instance('codex-home-b');
  const readiness = b.checkReadiness();
  const state = b.authenticationState!.read();
  const opening = Promise.resolve(b.adapter.createSession(codexSessionInput(homes, { sessionId: 'codex-session-b' })));
  opening.catch(() => undefined);
  const joined = homes.authentication('codex-home-b').signOut!({});
  const refused = await refusedAtOnce(homes.read(homes.authentication('codex-home-b').start({ attemptId: 'login-b', flow: 'browser' })));
  assert.deepEqual(refused, [{
    attemptId: 'login-b', status: 'failed', occurredAt: AUTH_NOW, error: loginError('codex_login_in_progress', 'Codex is signing out.'),
  }]);
  assert.deepEqual(await Promise.all([readiness, state, opening, joined].map(isPending)), [true, true, true, true]);
  assert.equal(homes.count('probe', SHARED_HOME), probedBeforeSignOut);
  assert.equal((await homes.instance('codex-home-c').checkReadiness()).status, 'ready');
  assert.equal((await homes.instance('codex-home-c').authenticationState!.read()).status, 'authenticated');

  accounts[SHARED_HOME] = 'none';
  signOut.answer('account/logout');
  assert.deepEqual(await Promise.all([signingOut, joined]), [{ status: 'completed' }, { status: 'completed' }]);
  assert.equal((await readiness).reason?.code, 'codex_login_required');
  assert.deepEqual(await state, { status: 'unauthenticated', checkedAt: AUTH_NOW });
  await assert.rejects(opening, { message: 'codex_login_required' });
  assert.equal(homes.count('login', SHARED_HOME), 1, 'one sign-out process for both instances');
  assert.equal(homes.count('session', SHARED_HOME), 0);
});

test("a caller that joins a sign-out and aborts gets accepted, as the logout was sent, while the sign-out goes on for every other caller", TIMEOUT, async (t) => {
  const signOut = createScriptedCodexLogin({ hold: ['account/logout'] });
  const accounts: Record<string, 'chatgpt' | 'none'> = { [SHARED_HOME]: 'chatgpt' };
  const homes = await createCodexHomes(t, {
    accounts, instances: { 'codex-home-a': SHARED_HOME, 'codex-home-b': SHARED_HOME }, logins: { [SHARED_HOME]: [signOut] },
  });
  const signingOut = homes.authentication('codex-home-a').signOut!({});
  await signOut.received('account/logout');
  const leaving = new AbortController();
  const joined = homes.authentication('codex-home-b').signOut!({ signal: leaving.signal });
  leaving.abort();
  assert.deepEqual(await joined, { status: 'accepted' });
  assert.equal(await isPending(signingOut), true);
  accounts[SHARED_HOME] = 'none';
  signOut.answer('account/logout');
  assert.deepEqual(await signingOut, { status: 'completed' });
  assert.equal(homes.count('login', SHARED_HOME), 1);
});

test("opening a session waits out a sign-out in that session's home and then reads the account Codex left there", TIMEOUT, async (t) => {
  const signOut = createScriptedCodexLogin({ hold: ['account/logout'] });
  const released: string[] = [];
  const accounts: Record<string, 'chatgpt' | 'none'> = { [SHARED_HOME]: 'none', [SIGNED_IN_SESSION_HOME]: 'chatgpt' };
  const homes = await createCodexHomes(t, {
    accounts,
    instances: { 'codex-home-a': SHARED_HOME, 'codex-home-s': SIGNED_IN_SESSION_HOME },
    logins: { [SIGNED_IN_SESSION_HOME]: [signOut] },
    options: { sessionHome: async () => ({ path: SIGNED_IN_SESSION_HOME, release: async () => { released.push(SIGNED_IN_SESSION_HOME); } }) },
  });
  const signingOut = homes.authentication('codex-home-s').signOut!({});
  await signOut.received('account/logout');
  const probedBeforeSignOut = homes.count('probe', SIGNED_IN_SESSION_HOME);

  const opening = Promise.resolve(homes.instance('codex-home-a').adapter.createSession(codexSessionInput(homes, { sessionId: 'codex-session-in' })));
  opening.catch(() => undefined);
  assert.equal(await isPending(opening), true);
  assert.equal(homes.count('probe', SIGNED_IN_SESSION_HOME), probedBeforeSignOut);

  accounts[SIGNED_IN_SESSION_HOME] = 'none';
  signOut.answer('account/logout');
  assert.deepEqual(await signingOut, { status: 'completed' });
  await assert.rejects(opening, { message: 'codex_login_required' });
  assert.deepEqual(released, [SIGNED_IN_SESSION_HOME]);
  assert.equal(homes.count('session', SIGNED_IN_SESSION_HOME), 0);
});

test('while Codex holds account/logout, no login starts in that home from any instance on it; a login in another home starts', TIMEOUT, async (t) => {
  const signOut = createScriptedCodexLogin({ hold: ['account/logout'] });
  const afterSignOut = createScriptedCodexLogin({ loginId: 'codex-login-after' });
  const other = createScriptedCodexLogin({ loginId: 'codex-login-other' });
  const homes = await createCodexHomes(t, {
    accounts: { [SHARED_HOME]: 'chatgpt', [OTHER_HOME]: 'none' },
    instances: { 'codex-home-a': SHARED_HOME, 'codex-home-b': SHARED_HOME, 'codex-home-c': OTHER_HOME },
    logins: { [SHARED_HOME]: [signOut, afterSignOut], [OTHER_HOME]: [other] },
  });
  const signingOut = homes.authentication('codex-home-a').signOut!({});
  await signOut.received('account/logout');

  for (const instanceId of ['codex-home-a', 'codex-home-b']) {
    const attemptId = `login-during-sign-out-${instanceId}`;
    const refused = await refusedAtOnce(homes.read(homes.authentication(instanceId).start({ attemptId, flow: 'device_code' })));
    assert.deepEqual(refused, [{
      attemptId, status: 'failed', occurredAt: AUTH_NOW, error: loginError('codex_login_in_progress', 'Codex is signing out.'),
    }]);
  }
  assert.equal(homes.count('login', SHARED_HOME), 1, 'only the sign-out process');
  const elsewhere = homes.read(homes.authentication('codex-home-c').start({ attemptId: 'login-other-home', flow: 'device_code' }));
  assert.equal((await elsewhere.untilAwaitingUser()).providerLoginId, other.loginId);

  signOut.answer('account/logout');
  assert.deepEqual(await signingOut, { status: 'completed' });
  const after = homes.read(homes.authentication('codex-home-b').start({ attemptId: 'login-after-sign-out', flow: 'device_code' }));
  assert.equal((await after.untilAwaitingUser()).providerLoginId, afterSignOut.loginId);
  assert.equal(homes.count('login', SHARED_HOME), 2);
});

test('a login in progress refuses a sign-out from any instance on its home, and a sign-out in another home runs', TIMEOUT, async (t) => {
  const login = createScriptedCodexLogin();
  const otherSignOut = createScriptedCodexLogin({ loginId: 'codex-sign-out-other' });
  const homes = await createCodexHomes(t, {
    accounts: { [SHARED_HOME]: 'none', [OTHER_HOME]: 'chatgpt' },
    instances: { 'codex-home-a': SHARED_HOME, 'codex-home-b': SHARED_HOME, 'codex-home-c': OTHER_HOME },
    logins: { [SHARED_HOME]: [login], [OTHER_HOME]: [otherSignOut] },
  });
  const attempt = homes.read(homes.authentication('codex-home-a').start({ attemptId: 'login-holding-home', flow: 'browser' }));
  await attempt.untilAwaitingUser();

  for (const instanceId of ['codex-home-a', 'codex-home-b']) {
    assert.deepEqual(await homes.authentication(instanceId).signOut!({}), {
      status: 'failed', error: loginError('codex_login_in_progress', 'Codex cannot sign out while a login is in progress.'),
    });
  }
  assert.equal(homes.count('login', SHARED_HOME), 1);
  assert.deepEqual(await homes.authentication('codex-home-c').signOut!({}), { status: 'completed' });
  assert.deepEqual(otherSignOut.params('account/logout'), [null]);

  login.complete(false);
  assert.deepEqual((await attempt.rest()).map(outcome), ['codex_chatgpt_login_failed']);
});

test('a login completed through one instance makes every instance on its home read Codex again, and none on another home', TIMEOUT, async (t) => {
  const login = createScriptedCodexLogin();
  const accounts = { [SHARED_HOME]: 'none', [OTHER_HOME]: 'none' } as Record<string, 'chatgpt' | 'none'>;
  const homes = await createCodexHomes(t, {
    accounts,
    instances: { 'codex-home-a': SHARED_HOME, 'codex-home-b': SHARED_HOME, 'codex-home-c': OTHER_HOME },
    logins: { [SHARED_HOME]: [login] },
  });
  for (const instanceId of ['codex-home-b', 'codex-home-c']) {
    assert.equal((await homes.instance(instanceId).checkReadiness()).reason?.code, 'codex_login_required');
  }

  const attempt = homes.read(homes.authentication('codex-home-a').start({ attemptId: 'login-shared-home', flow: 'device_code' }));
  await attempt.untilAwaitingUser();
  accounts[SHARED_HOME] = 'chatgpt';
  login.complete(true);
  assert.deepEqual((await attempt.rest()).map(outcome), ['completed']);

  const probes = { shared: homes.count('probe', SHARED_HOME), other: homes.count('probe', OTHER_HOME) };
  assert.equal((await homes.instance('codex-home-b').checkReadiness()).status, 'ready');
  assert.equal((await homes.instance('codex-home-c').checkReadiness()).reason?.code, 'codex_login_required');
  assert.deepEqual({ shared: homes.count('probe', SHARED_HOME), other: homes.count('probe', OTHER_HOME) },
    { shared: probes.shared + 1, other: probes.other });
});

test('publishing a home change after logout allows a fresh sign-out immediately', async (t) => {
  let writes = 0;
  const logout = async () => { writes++; return { status: 'completed' } as const; };
  let second: ReturnType<typeof homes.signOut> | undefined;
  const homes = createCodexAuthenticationHomes({
    authMode: 'chatgpt', env: { CODEX_HOME: SHARED_HOME }, now: () => new Date(AUTH_NOW),
    readAccount: async () => ({ kind: 'signed_out' as const }), onAccount() {},
    onChanged() { second ??= homes.signOut(logout); },
  });
  t.after(() => homes.dispose());
  assert.deepEqual(await homes.signOut(logout), { status: 'completed' });
  assert.deepEqual(await second, { status: 'completed' });
  assert.equal(writes, 2);
});
