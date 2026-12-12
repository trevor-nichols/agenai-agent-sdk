// ------------------------------------------------------------------------------------------------
//                authenticationLogin.test.ts - Claude's own terminal login, confirmed by status polls
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { symlink } from 'node:fs/promises';
import { join } from 'node:path';

import { parseAgentInstanceId } from '@agen-ai/agent-protocol';
import { createClaudeCodeProviderDriver } from '@agen-ai/provider-claude-code/node';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import {
  assertEnded,
  createAuthenticationFixture,
  readProgress,
  settledWithin,
  startLogin,
  type AuthenticationFixture,
} from './support/authenticationFixture.js';

async function waitForPolls(fixture: AuthenticationFixture, count: number): Promise<void> {
  const target = (await fixture.invocations('auth status')).length + count;
  const deadline = Date.now() + 5_000;
  while ((await fixture.invocations('auth status')).length < target) {
    assert.ok(Date.now() < deadline, 'the login should keep polling Claude status');
    await delay(20);
  }
}

test('login shows Claude\'s own command and completes when the user\'s terminal signs in', async (t) => {
  const fixture = await createAuthenticationFixture(t);
  const events = startLogin(fixture, 'terminal-login');
  const prompt = await readProgress(events);
  assert.equal(prompt.status, 'awaiting_user');
  assert.deepEqual(prompt.interaction, { kind: 'command', command: fixture.claude.path, args: ['auth', 'login', '--claudeai'] });
  assert.ok(prompt.expiresAt);
  assert.deepEqual(await fixture.invocations('auth login'), []);
  await fixture.runInUserTerminal(prompt.interaction.command, prompt.interaction.args);
  const completion = await readProgress(events);
  assert.deepEqual([completion.status, completion.accountLabel], ['completed', 'Claude Pro']);
  await assertEnded(events);
  assert.equal(fixture.changes(), 1);
  const { status, method, planLabel } = await fixture.authenticationState.read();
  assert.deepEqual([status, method, planLabel], ['authenticated', 'harness_login', 'Claude Pro']);
  assert.equal((await fixture.invocations('auth login')).length, 1);
});

test('with a config directory the command signs the user\'s terminal into the same home', async (t) => {
  const fixture = await createAuthenticationFixture(t, { configDir: 'claude-config' });
  const events = startLogin(fixture, 'config-login');
  const prompt = await readProgress(events);
  assert.deepEqual(prompt.interaction, {
    kind: 'command', command: '/usr/bin/env',
    args: [`CLAUDE_CONFIG_DIR=${fixture.configDir}`, fixture.claude.path, 'auth', 'login', '--claudeai'],
  });
  assert.ok(prompt.interaction?.kind === 'command');
  const completion = events.next();
  await fixture.runInUserTerminal(fixture.claude.path, ['auth', 'login', '--claudeai']);
  await waitForPolls(fixture, 3);
  assert.equal(await settledWithin(completion, 100), 'pending');
  await fixture.runInUserTerminal(prompt.interaction.command, prompt.interaction.args);
  const done = await completion;
  assert.equal(done.done === false && done.value.kind === 'authentication' ? done.value.progress.status : done, 'completed');
  await assertEnded(events);
  assert.deepEqual((await fixture.invocations('auth login')).map((entry) => entry.scriptedHome), [false, true]);
});

test('login passes --claudeai only when Claude lists it', async (t) => {
  const fixture = await createAuthenticationFixture(t, { input: { loginMethods: ['--console', '--sso'] } });
  const events = startLogin(fixture, 'default-method');
  assert.deepEqual((await readProgress(events)).interaction, { kind: 'command', command: fixture.claude.path, args: ['auth', 'login'] });
  assert.deepEqual(await fixture.authentication.cancel({ attemptId: 'default-method' }), { status: 'canceled' });
  assert.equal((await readProgress(events)).status, 'canceled');
});

test('an account signed in before the attempt is never a new success', async (t) => {
  const fixture = await createAuthenticationFixture(t, { state: { account: 'subscription' } });
  const events = startLogin(fixture, 'existing-account');
  const prompt = await readProgress(events);
  const pending = events.next();
  await waitForPolls(fixture, 4);
  assert.equal(await settledWithin(pending, 100), 'pending');
  assert.deepEqual(await fixture.authentication.cancel({ attemptId: 'existing-account' }), { status: 'canceled' });
  const canceled = await pending;
  assert.equal(canceled.done === false && canceled.value.kind === 'authentication' && canceled.value.progress.status, 'canceled');
  await assertEnded(events);
  assert.equal(fixture.changes(), 0);

  const again = startLogin(fixture, 'same-account-again');
  await readProgress(again);
  assert.ok(prompt.interaction?.kind === 'command');
  await fixture.runInUserTerminal(prompt.interaction.command, prompt.interaction.args);
  assert.deepEqual([(await readProgress(again)).status, fixture.changes()], ['completed', 1]);
  await assertEnded(again);
});

test('the deadline expires an unfinished login, and a past deadline never runs Claude', async (t) => {
  const fixture = await createAuthenticationFixture(t);
  const events = startLogin(fixture, 'expiring', { deadlineAt: new Date(Date.now() + 800).toISOString() });
  assert.equal((await readProgress(events)).status, 'awaiting_user');
  assert.equal((await readProgress(events)).status, 'expired');
  await assertEnded(events);
  assert.deepEqual(await fixture.authentication.cancel({ attemptId: 'expiring' }), { status: 'canceled' });

  const before = (await fixture.invocations()).length;
  const expired = startLogin(fixture, 'already-expired', { deadlineAt: '2020-01-01T00:00:00.000Z' });
  assert.equal((await readProgress(expired)).status, 'expired');
  await assertEnded(expired);
  assert.equal((await fixture.invocations()).length, before);
});

test('joined cancels stop the polling group and leave one canceled outcome for the reader', async (t) => {
  const fixture = await createAuthenticationFixture(t, { input: { statusTimeoutMs: 1_500 } });
  const events = startLogin(fixture, 'cancel-me');
  assert.equal((await readProgress(events)).status, 'awaiting_user');
  await fixture.update({ statusFailure: 'hang' });
  await fixture.waitForDescendant();
  const polls = (await fixture.invocations('auth status')).length;
  const caller = new AbortController();
  const leaving = Promise.resolve(fixture.authentication.cancel({ attemptId: 'cancel-me', reason: 'user_requested', signal: caller.signal }));
  const waiting = fixture.authentication.cancel({ attemptId: 'cancel-me' });
  caller.abort();
  assert.deepEqual(await settledWithin(leaving, 250), { status: 'accepted' });
  assert.deepEqual(await waiting, { status: 'canceled' });
  assert.deepEqual((await fixture.descendants()).running, []);
  assert.equal((await readProgress(events)).status, 'canceled');
  await assertEnded(events);
  assert.equal((await fixture.invocations('auth status')).length, polls, 'cancel does not start a confirmation command');
  assert.deepEqual(fixture.diagnostics.filter((entry) => 'operation' in entry && entry.operation === 'login'), []);
  const unknown = await fixture.authentication.cancel({ attemptId: 'never-started' });
  assert.deepEqual([unknown.status, unknown.error?.code], ['failed', 'claude_code_login_attempt_unknown']);
});

for (const unread of [false, true]) test(`raw login with a retained ${unread ? 'unread' : 'active'} reader and an aborted cancel has one outcome`, async (t) => {
  const fixture = await createAuthenticationFixture(t);
  const reports: string[] = [];
  const driver = createClaudeCodeProviderDriver({ pathToClaudeCodeExecutable: fixture.claude.path, credentials: 'harness-login',
    env: fixture.env, limits: { credentialReadMs: 100 }, onDiagnostic: (entry) => {
      if (entry.operation === 'login' && entry.outcome) reports.push(entry.outcome);
    } });
  const instance = await driver.materialize({
    providerKey: driver.providerKey, instanceId: parseAgentInstanceId('login-cancel-race'), driverConfiguration: {},
  });
  t.after(() => instance.dispose());
  const authentication = instance.adapter.authentication;
  assert.equal(authentication.kind, 'supported');
  const outputs = authentication.start({ attemptId: 'cancel-race', flow: 'terminal' });
  if (!unread) {
    const prompt = await readProgress(outputs[Symbol.asyncIterator]());
    assert.equal(prompt.status, 'awaiting_user');
    assert.ok(prompt.interaction?.kind === 'command');
    await fixture.update({ statusFailure: 'hang' });
    await fixture.runInUserTerminal(prompt.interaction.command, prompt.interaction.args);
    await fixture.waitForDescendant();
  }
  const polls = (await fixture.invocations('auth status')).length;
  const caller = new AbortController();
  const cancel = authentication.cancel({ attemptId: 'cancel-race', signal: caller.signal });
  caller.abort();
  assert.deepEqual(await cancel, { status: 'accepted' });
  const reader = outputs[Symbol.asyncIterator]();
  assert.equal((await readProgress(reader)).status, 'canceled');
  await assertEnded(reader);
  assert.equal((await fixture.invocations('auth status')).length, polls);
  assert.deepEqual(await authentication.cancel({ attemptId: 'cancel-race' }), { status: 'canceled' });
  assert.deepEqual(reports, []);
});

test('terminal login already observed stays with the reader when cancel aborts', async (t) => {
  const fixture = await createAuthenticationFixture(t);
  const events = startLogin(fixture, 'completed-then-cancel');
  const prompt = await readProgress(events);
  assert.ok(prompt.interaction?.kind === 'command');
  await fixture.runInUserTerminal(prompt.interaction.command, prompt.interaction.args);
  while (!fixture.changes()) await delay(15);
  const caller = new AbortController();
  const cancel = fixture.authentication.cancel({ attemptId: 'completed-then-cancel', signal: caller.signal });
  caller.abort();
  assert.deepEqual(await cancel, { status: 'accepted' });
  assert.equal((await readProgress(events)).status, 'completed');
  await assertEnded(events);
  assert.deepEqual(fixture.diagnostics.filter((entry) => 'operation' in entry && entry.operation === 'login'), []);
});

test('one login runs per instance and per config home, including a symlinked home', async (t) => {
  const fixture = await createAuthenticationFixture(t);
  const alias = join(fixture.root, 'alias-home');
  await symlink(fixture.userHome, alias);
  const other = fixture.create({ env: { ...fixture.env, HOME: alias, CLAUDE_CONFIG_DIR: join(alias, '.claude') } });
  const events = startLogin(fixture, 'first');
  assert.equal((await readProgress(events)).status, 'awaiting_user');
  for (const [port, attemptId] of [[fixture.authentication, 'same-instance'], [other.authentication, 'same-home']] as const) {
    const refused = port.start({ attemptId, flow: 'terminal' })[Symbol.asyncIterator]();
    assert.equal((await readProgress(refused)).error?.code, 'claude_code_login_in_progress');
    await assertEnded(refused);
  }
  assert.equal((await other.authentication.signOut?.())?.error?.code, 'claude_code_login_in_progress');
  await fixture.authentication.cancel({ attemptId: 'first' });
  assert.equal((await readProgress(events)).status, 'canceled');
  const next = startLogin(other, 'after-release');
  assert.equal((await readProgress(next)).status, 'awaiting_user');
  await other.authentication.cancel({ attemptId: 'after-release' });
});

test('authentication state answers while the login iterator is held at its prompt', async (t) => {
  const fixture = await createAuthenticationFixture(t);
  const events = startLogin(fixture, 'held');
  const prompt = await readProgress(events);
  assert.equal((await settledWithin(Promise.resolve(fixture.authenticationState.read()), 5_000) as { status?: string }).status, 'unauthenticated');
  assert.ok(prompt.interaction?.kind === 'command');
  await fixture.runInUserTerminal(prompt.interaction.command, prompt.interaction.args);
  const read = await settledWithin(Promise.resolve(fixture.authenticationState.read()), 5_000);
  assert.deepEqual(read !== 'pending' && [read.status, read.method, read.planLabel], ['authenticated', 'harness_login', 'Claude Pro']);
  assert.equal((await readProgress(events)).status, 'completed');
  await assertEnded(events);
});

for (const mode of ['abort', 'return', 'dispose'] as const) {
  test(`the login iterator ends after ${mode} once its own cleanup finishes`, async (t) => {
    const fixture = await createAuthenticationFixture(t);
    const owner = fixture.create();
    const controller = new AbortController();
    const events = startLogin(owner, `teardown-${mode}`, { signal: controller.signal });
    assert.equal((await readProgress(events)).status, 'awaiting_user');
    if (mode === 'return') {
      assert.equal((await events.return?.())?.done, true);
    } else if (mode === 'abort') {
      const pending = events.next();
      controller.abort();
      assert.deepEqual(await settledWithin(pending, 250), { done: true, value: undefined });
    } else {
      const disposed = owner.dispose();
      assert.equal((await readProgress(events)).status, 'canceled');
      await assertEnded(events);
      await disposed;
    }
    await owner.dispose();
    const next = startLogin(fixture, `after-${mode}`);
    assert.equal((await readProgress(next)).status, 'awaiting_user');
    await fixture.authentication.cancel({ attemptId: `after-${mode}` });
  });
}
