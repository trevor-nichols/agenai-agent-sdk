// ------------------------------------------------------------------------------------------------
//                authHomeState.test.ts - A session's account and environment follow the Codex home it runs in - Dependencies: authHomes
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import { parseAgentTurnId } from '@agen-ai/agent-protocol';
import type { AgentProviderSession } from '@agen-ai/agent-runtime';

import { createScriptedCodexLogin, isPending, outcome } from './support/authLogin.js';
import { createCodexHomes, type CodexHomeAccount } from './support/authHomes.js';
import { codexSessionInput } from './support/codexHarness.js';
import { turnCompleted } from './support/environmentFixture.js';
import { readProviderOutputs } from './support/providerExecutionReader.js';

const TIMEOUT = { timeout: 5_000 };
const INSTANCE_HOME = '/srv/codex-homes/instance';
const SESSION_HOME = '/srv/codex-homes/session';

function turn(session: Pick<AgentProviderSession, 'startTurn'>, turnId: string) {
  return Array.fromAsync(readProviderOutputs(session.startTurn({
    turnId: parseAgentTurnId(turnId), interactionMode: 'default', parts: [{ type: 'text', text: 'Continue.' }],
  }).outputs));
}

test("signing out of the instance home leaves a session in its own home running; signing out of the session's home retires its environment", TIMEOUT, async (t) => {
  const accounts: Record<string, CodexHomeAccount> = { [INSTANCE_HOME]: 'chatgpt', [SESSION_HOME]: 'chatgpt' };
  const homes = await createCodexHomes(t, {
    accounts,
    instances: { 'codex-home-a': INSTANCE_HOME, 'codex-home-s': SESSION_HOME },
    logins: {
      [INSTANCE_HOME]: [createScriptedCodexLogin({ loginId: 'codex-sign-out-instance' })],
      [SESSION_HOME]: [createScriptedCodexLogin({ loginId: 'codex-sign-out-session' })],
    },
    options: { sessionHome: async () => ({ path: SESSION_HOME, release: async () => undefined }) },
  });
  const session = await homes.instance('codex-home-a').adapter.createSession(codexSessionInput(homes, { sessionId: 'codex-session-own-home' }));
  assert.ok(turnCompleted(await turn(session, 'codex-turn-before')));

  accounts[INSTANCE_HOME] = 'none';
  assert.deepEqual(await homes.authentication('codex-home-a').signOut!({}), { status: 'completed' });
  const afterInstanceSignOut = turn(session, 'codex-turn-after-instance-sign-out');
  await assert.doesNotReject(afterInstanceSignOut);
  assert.ok(turnCompleted(await afterInstanceSignOut));

  accounts[SESSION_HOME] = 'none';
  assert.deepEqual(await homes.authentication('codex-home-s').signOut!({}), { status: 'completed' });
  await assert.rejects(turn(session, 'codex-turn-after-session-sign-out'), { message: 'codex_environment_source_changed' });
  assert.equal(homes.count('session', SESSION_HOME), 1);
});

test("an account Codex read before a sign-out of the session's home finished admits no session there; the home is released", TIMEOUT, async (t) => {
  const accounts: Record<string, CodexHomeAccount> = { [INSTANCE_HOME]: 'chatgpt', [SESSION_HOME]: 'chatgpt' };
  const reading = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<void>();
  const released: string[] = [];
  const homes = await createCodexHomes(t, {
    accounts,
    instances: { 'codex-home-a': INSTANCE_HOME, 'codex-home-s': SESSION_HOME },
    logins: { [SESSION_HOME]: [createScriptedCodexLogin({ loginId: 'codex-sign-out-session' })] },
    holdProbeAnswer: (home, method) => {
      if (home !== SESSION_HOME || method !== 'account/read') return undefined;
      reading.resolve();
      return answer.promise;
    },
    options: { sessionHome: async () => ({ path: SESSION_HOME, release: async () => { released.push(SESSION_HOME); } }) },
  });
  const opening = Promise.resolve(homes.instance('codex-home-a').adapter.createSession(codexSessionInput(homes, { sessionId: 'codex-session-raced' })));
  opening.catch(() => undefined);
  await reading.promise;

  accounts[SESSION_HOME] = 'none';
  assert.deepEqual(await homes.authentication('codex-home-s').signOut!({}), { status: 'completed' });
  answer.resolve();
  await assert.rejects(opening, { message: 'codex_environment_source_changed' });
  assert.deepEqual(released, [SESSION_HOME]);
});

test("a session home's account is read in the session's own directory once a sign-out there settled: a project whose Codex configuration needs no OpenAI login opens", TIMEOUT, async (t) => {
  const signOut = createScriptedCodexLogin({ hold: ['account/logout'] });
  const accounts: Record<string, CodexHomeAccount> = { [INSTANCE_HOME]: 'none', [SESSION_HOME]: 'chatgpt' };
  const homes = await createCodexHomes(t, {
    accounts,
    instances: { 'codex-home-a': INSTANCE_HOME, 'codex-home-s': SESSION_HOME },
    logins: { [SESSION_HOME]: [signOut] },
    projects: { 'local-model': 'not_required' },
    options: { sessionHome: async () => ({ path: SESSION_HOME, release: async () => undefined }) },
  });
  const signingOut = homes.authentication('codex-home-s').signOut!({});
  await signOut.received('account/logout');
  const instance = homes.instance('codex-home-a');
  const opening = Promise.resolve(instance.adapter.createSession(
    codexSessionInput(homes, { sessionId: 'codex-session-local', workingDirectory: homes.project('local-model') })));
  opening.catch(() => undefined);
  assert.equal(await isPending(opening), true);

  accounts[SESSION_HOME] = 'none';
  signOut.answer('account/logout');
  assert.deepEqual(await signingOut, { status: 'completed' });
  await assert.doesNotReject(opening);
  assert.ok(turnCompleted(await turn(await opening, 'codex-turn-local')));
  await assert.rejects(Promise.resolve(instance.adapter.createSession(codexSessionInput(homes, { sessionId: 'codex-session-catalog' }))),
    { message: 'codex_login_required' });
  assert.equal(homes.count('session', SESSION_HOME), 1);
});

/** Starts `reader` with its first Codex read held, lets `change` complete on the instance home, then lets the read finish. */
async function overtakenRead(t: TestContext, reader: 'readiness' | 'the sign-in state' | 'the configuration', change: 'login' | 'sign-out') {
  const process = createScriptedCodexLogin();
  const accounts: Record<string, CodexHomeAccount> = { [INSTANCE_HOME]: change === 'login' ? 'none' : 'chatgpt' };
  const answer = Promise.withResolvers<void>();
  const reading = Promise.withResolvers<void>();
  let hold: Promise<void> | undefined;
  const homes = await createCodexHomes(t, {
    accounts, instances: { 'codex-home-a': INSTANCE_HOME }, logins: { [INSTANCE_HOME]: [process] },
    holdProbeAnswer: (_home, method) => {
      if (method !== (reader === 'the configuration' ? 'model/list' : 'account/read')) return undefined;
      const held = hold;
      hold = undefined;
      if (held) reading.resolve();
      return held;
    },
  });
  const instance = homes.instance('codex-home-a');
  hold = answer.promise;
  const stale = reader === 'readiness' ? instance.checkReadiness()
    : reader === 'the sign-in state' ? instance.authenticationState!.read() : instance.configuration!.listConfiguration();
  await reading.promise;

  if (change === 'login') {
    const attempt = homes.read(homes.authentication('codex-home-a').start({ attemptId: 'login-during-read', flow: 'browser' }));
    await attempt.untilAwaitingUser();
    accounts[INSTANCE_HOME] = 'chatgpt';
    process.complete(true);
    assert.deepEqual((await attempt.rest()).map(outcome), ['completed']);
  } else {
    accounts[INSTANCE_HOME] = 'none';
    assert.deepEqual(await homes.authentication('codex-home-a').signOut!({}), { status: 'completed' });
  }
  answer.resolve();
  await stale;
  return { homes, instance };
}

test("an account read that started before a login completed leaves the instance's quota on the account the login left", TIMEOUT, async (t) => {
  for (const reader of ['readiness', 'the sign-in state'] as const) {
    await t.test(reader, async (sub) => {
      const { homes, instance } = await overtakenRead(sub, reader, 'login');
      const port = instance.accountQuota;
      if (port.kind !== 'query_and_observe') throw new Error('Codex instances read their account quota.');
      assert.equal((await port.query({ signal: new AbortController().signal })).state, 'available');
      assert.equal(homes.count('account_quota', INSTANCE_HOME), 1);
    });
  }
});

test("a settings read that started before a sign-out completed leaves no settings behind: the configuration is read from Codex again", TIMEOUT, async (t) => {
  for (const reader of ['readiness', 'the configuration'] as const) {
    await t.test(reader, async (sub) => {
      const { homes, instance } = await overtakenRead(sub, reader, 'sign-out');
      const probes = homes.count('probe', INSTANCE_HOME);
      await instance.configuration!.listConfiguration();
      assert.equal(homes.count('probe', INSTANCE_HOME), probes + 1);
    });
  }
});
