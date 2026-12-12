// ------------------------------------------------------------------------------------------------
//                authenticationSignOut.test.ts - Claude's own sign-out, settled by a fresh status read
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { ClaudeCodeDiagnostic } from '../src/node/diagnostics.js';
import { createClaudeCodeProcessRegistry } from '../src/node/session/processRegistry.js';
import { createAuthenticationFixture, readProgress, startLogin } from './support/authenticationFixture.js';
import { openDriverInstance, openTestInstance } from './support/harness.js';

test('sign-out completes once Claude reports no account, and a repeated sign-out joins it', async (t) => {
  const fixture = await createAuthenticationFixture(t, { state: { account: 'subscription' } });
  const signOut = fixture.authentication.signOut!;
  const receipts = await Promise.all([signOut(), signOut()]);
  assert.deepEqual(receipts, [{ status: 'completed' }, { status: 'completed' }]);
  assert.equal((await fixture.invocations('auth logout')).length, 1);
  assert.equal((await fixture.authenticationState.read()).status, 'unauthenticated');
  assert.deepEqual([fixture.changes(), fixture.diagnostics], [1, []]);
});

for (const [entryPoint, open] of [['direct driver', openDriverInstance], ['registry', openTestInstance]] as const) {
  test(`${entryPoint}: a pre-aborted sign-out cannot join an active sign-out`, async (t) => {
    const fixture = await createAuthenticationFixture(t, { state: { account: 'subscription' } });
    const diagnostics: ClaudeCodeDiagnostic[] = [];
    const { instance } = await open(t, [], { credentials: 'harness-login', pathToClaudeCodeExecutable: fixture.claude.path,
      env: fixture.env, onDiagnostic: (event) => diagnostics.push(event) });
    const auth = instance.adapter.authentication;
    assert.ok(auth.kind === 'supported' && auth.signOut);
    const signOut = auth.signOut;
    const signal = AbortSignal.abort(new DOMException('Caller canceled before sign-out', 'AbortError'));
    const active = signOut();
    const [activeResult, earlyResult] = await Promise.allSettled([active, Promise.resolve().then(() => signOut({ signal }))]);
    assert.deepEqual(activeResult, { status: 'fulfilled', value: { status: 'completed' } });
    assert.ok(earlyResult.status === 'rejected');
    assert.equal(earlyResult.reason, signal.reason);
    assert.equal((await fixture.invocations('auth logout')).length, 1);
    assert.deepEqual(diagnostics.filter(({ operation }) => operation === 'sign_out'), []);
  });
}

test('a failed native sign-out reports failed with one content-free diagnostic', async (t) => {
  const fixture = await createAuthenticationFixture(t, { state: { account: 'subscription', logout: 'fail' } });
  const receipt = await fixture.authentication.signOut!();
  assert.deepEqual([receipt.status, receipt.error?.code], ['failed', 'claude_code_logout_incomplete']);
  assert.deepEqual(fixture.diagnostics, [{
    reasonCode: 'claude_code_logout_failed', exitCode: 1, signal: null,
    stderrBytes: Buffer.byteLength("Couldn't log out: scripted failure\n"), harnessLogs: fixture.harnessLogs,
  }]);
  assert.equal(JSON.stringify(receipt).includes('scripted failure'), false);
  assert.equal((await fixture.authenticationState.read()).status, 'authenticated');
  assert.equal(fixture.changes(), 0);
});

test('a hanging sign-out is stopped at its deadline and settled by the account Claude still reports', async (t) => {
  const fixture = await createAuthenticationFixture(t, {
    state: { account: 'subscription', logout: 'hang' }, input: { logoutTimeoutMs: 500 },
  });
  const receipt = await fixture.authentication.signOut!();
  assert.deepEqual([receipt.status, receipt.error?.code], ['failed', 'claude_code_logout_incomplete']);
  assert.deepEqual(fixture.diagnostics, [{
    reasonCode: 'claude_code_logout_timeout', exitCode: null, signal: 'SIGKILL', stderrBytes: 0, harnessLogs: fixture.harnessLogs,
  }]);
  assert.deepEqual(await fixture.descendants(), { started: 1, running: [] });
});

test('a caller that stops waiting for a sign-out gets accepted at once: the sign-out stays the instance\'s, its group registered, and its outcome is reported once', async (t) => {
  const processes = createClaudeCodeProcessRegistry();
  const fixture = await createAuthenticationFixture(t, {
    state: { account: 'subscription', logout: 'hang' }, input: { logoutTimeoutMs: 20_000, processes },
  });
  const controller = new AbortController();
  const receipt = fixture.authentication.signOut!({ signal: controller.signal });
  await fixture.waitForDescendant();
  assert.equal(processes.size(), 1, 'the sign-out\'s Claude Code is registered with the instance until its group is confirmed ended');
  const joiner = new AbortController();
  const joined = fixture.authentication.signOut!({ signal: joiner.signal });
  joiner.abort();
  assert.deepEqual(await joined, { status: 'accepted' });
  controller.abort();
  assert.deepEqual(await receipt, { status: 'accepted' });
  assert.equal((await fixture.descendants()).running.length, 1, 'the sign-out Claude Code runs goes on');
  assert.deepEqual(fixture.diagnostics, []);
  await fixture.owner.dispose();
  assert.deepEqual(await fixture.descendants(), { started: 1, running: [] });
  assert.equal(processes.size(), 0);
  const settled = (fixture.diagnostics as ClaudeCodeDiagnostic[]).filter((entry) => entry.reasonCode === 'claude_code_abandoned_call_settled');
  assert.deepEqual(settled.map((entry) => [entry.operation, entry.outcome]), [['sign_out', 'accepted']]);
});

test('a sign-out whose result Claude cannot confirm stays accepted', async (t) => {
  const fixture = await createAuthenticationFixture(t, { state: { account: 'subscription', statusFailure: 'malformed' } });
  assert.deepEqual(await fixture.authentication.signOut!(), { status: 'accepted' });
  assert.deepEqual(fixture.diagnostics.map(({ reasonCode }) => reasonCode), ['claude_code_auth_status_malformed']);
  assert.equal(fixture.changes(), 0);
  await fixture.update({ statusFailure: null });
  assert.deepEqual(await fixture.authentication.signOut!(), { status: 'completed' });
  assert.equal(fixture.changes(), 1);
});

test('sign-out is refused while a login holds the config home', async (t) => {
  const fixture = await createAuthenticationFixture(t, { state: { account: 'subscription' } });
  const other = fixture.create();
  const events = startLogin(fixture, 'holding');
  assert.equal((await readProgress(events)).status, 'awaiting_user');
  for (const port of [fixture.authentication, other.authentication]) {
    const refused = await port.signOut!();
    assert.deepEqual([refused.status, refused.error?.code], ['failed', 'claude_code_login_in_progress']);
  }
  assert.deepEqual(await fixture.invocations('auth logout'), []);
  await fixture.authentication.cancel({ attemptId: 'holding' });
  assert.deepEqual(await other.authentication.signOut!(), { status: 'completed' });
});

test('a sign-out still awaited by another caller produces no abandonment report', async (t) => {
  const receipts: string[] = [];
  const fixture = await createAuthenticationFixture(t, { state: { account: 'subscription' },
    input: { owe: (name) => { receipts.push(name); } } });
  const controller = new AbortController();
  const first = fixture.authentication.signOut!({ signal: controller.signal });
  const joined = fixture.authentication.signOut!();
  controller.abort();
  assert.equal((await first).status, 'accepted');
  assert.equal((await joined).status, 'completed');
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(fixture.diagnostics, []);
  assert.deepEqual(receipts, ['sign_out', 'auth_status']);
  assert.equal((await fixture.invocations('auth logout')).length, 1);
});

test('concurrent status readers share a command while an aborted reader leaves independently', async (t) => {
  const fixture = await createAuthenticationFixture(t, { state: { account: 'subscription' } });
  const controller = new AbortController();
  const first = fixture.authenticationState.read({ signal: controller.signal });
  const joined = fixture.authenticationState.read();
  controller.abort();
  await assert.rejects(Promise.resolve(first), (error) => error === controller.signal.reason);
  assert.equal((await joined).status, 'authenticated');
  await fixture.owner.dispose();
  assert.equal((await fixture.invocations('auth status')).length, 1);
  assert.deepEqual(fixture.diagnostics, []);
});

test('a new sign-out after a failed receipt sends another native command', async (t) => {
  const fixture = await createAuthenticationFixture(t, { state: { account: 'subscription', logout: 'fail' } });
  assert.equal((await fixture.authentication.signOut!()).status, 'failed');
  assert.equal((await fixture.authentication.signOut!()).status, 'failed');
  assert.equal((await fixture.invocations('auth logout')).length, 2);
  await fixture.update({ logout: 'succeed' });
  assert.equal((await fixture.authentication.signOut!()).status, 'completed');
  assert.equal((await fixture.invocations('auth logout')).length, 3);
});

test('an immediate retry after a failed status read starts a fresh command', async (t) => {
  const fixture = await createAuthenticationFixture(t, { state: { statusFailure: 'crash' } });
  assert.equal((await fixture.authenticationState.read()).status, 'unknown');
  assert.equal((await fixture.authenticationState.read()).status, 'unknown');
  assert.equal((await fixture.invocations('auth status')).length, 2);
  assert.deepEqual(fixture.diagnostics.map((event) => event.reasonCode),
    ['claude_code_auth_status_failed', 'claude_code_auth_status_failed']);
});
