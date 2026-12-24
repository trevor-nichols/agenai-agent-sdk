// ------------------------------------------------------------------------------------------------
//                signOutConfirmation.test.ts - OpenCode sign-out receipts across instances and caller departures
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  calls, completeLogin, integrations, login, options, outcome, port, providers, sameHome, switchDefaultToAnthropic,
} from './support/authStoreFixtures.js';
import { createOpenCodeHarness, until } from './support/harness.js';

test('two instances on one OpenCode home: an unsettled sign-out refuses the other\'s login, and its retry there keeps the original integration', async () => {
  const harness = await createOpenCodeHarness({ events: ['native-turn'], integrations: integrations(), providers, credentialRemovalFailures: 1 },
    { options, driverConfiguration: { credentials: 'harness-login' } });
  const second = await sameHome(harness);
  try {
    assert.deepEqual(await port(harness.instance).signOut(), { status: 'accepted' }, 'OpenCode refused one OpenAI removal');
    assert.deepEqual(outcome(await login(second.instance, 'login:during-sign-out').next()), ['failed', 'opencode_sign_out_in_progress']);
    switchDefaultToAnthropic(harness);
    assert.deepEqual(await port(second.instance).signOut(), { status: 'completed' });
    assert.deepEqual(calls(harness.requests(), 'DELETE', '/api/credential/'),
      ['/api/credential/cred_openai_key', '/api/credential/cred_openai_key'], 'Anthropic\'s account stays');
    const beforeConfirmation = harness.requests().length;
    assert.deepEqual(await port(harness.instance).signOut(), { status: 'completed' });
    assert.equal(harness.requests().length, beforeConfirmation, 'the first instance confirms the original sign-out without another request');
    const after = login(harness.instance, 'login:after-sign-out');
    assert.deepEqual(outcome(await after.next()), ['awaiting_user']);
    await port(harness.instance).cancel({ attemptId: 'login:after-sign-out' });
    await after.return?.();
  } finally {
    await second.dispose();
    await harness.dispose();
  }
});

test('an unbound confirmation cannot remove the default credential after the bound instance settled the retry', async () => {
  const harness = await createOpenCodeHarness({ events: ['native-turn'], integrations: integrations(), providers,
    defaultModel: { id: 'model', providerID: 'anthropic' }, credentialRemovalFailures: 2,
    oauth: { 'openai:chatgpt-browser': { polls: 0, outcome: 'complete' } } },
  { options, driverConfiguration: { credentials: 'harness-login' } });
  const other = await sameHome(harness);
  const removals = () => calls(harness.requests(), 'DELETE', '/api/credential/');
  try {
    await completeLogin(harness.instance, 'login:work');
    const bound = port(harness.instance);
    const unbound = port(other.instance);
    assert.deepEqual(await bound.signOut(), { status: 'accepted' });
    assert.deepEqual(await unbound.signOut(), { status: 'accepted' });
    assert.deepEqual(await bound.signOut(), { status: 'completed' });
    const [original] = removals();
    assert.ok(original && !original.endsWith('cred_anthropic'));
    assert.deepEqual(removals(), [original, original, original]);

    assert.deepEqual(await unbound.signOut(), { status: 'completed' });
    assert.deepEqual(removals(), [original, original, original], 'a cleanup confirmation never selects the default account');
    assert.deepEqual(await unbound.signOut(), { status: 'completed' });
    assert.ok(removals().includes('/api/credential/cred_anthropic'), 'a new explicit request selects the default account');
  } finally {
    await other.dispose();
    await harness.dispose();
  }
});

test('a new login binding on the same instance supersedes an old sign-out confirmation', async () => {
  const harness = await createOpenCodeHarness({ events: ['native-turn'], integrations: integrations(), providers,
    credentialRemovalFailures: 1, oauth: { 'openai:chatgpt-browser': { polls: 0, outcome: 'complete' } } },
  { options, driverConfiguration: { credentials: 'harness-login' } });
  const other = await sameHome(harness);
  try {
    const owner = port(harness.instance);
    assert.deepEqual(await owner.signOut(), { status: 'accepted' });
    assert.deepEqual(await port(other.instance).signOut(), { status: 'completed' });
    await completeLogin(harness.instance, 'login:new-owner');
    assert.deepEqual(await owner.signOut(), { status: 'completed' });
    assert.equal(calls(harness.requests(), 'DELETE', '/api/credential/').length, 3);
    assert.equal((await harness.instance.authenticationState!.read()).status, 'unknown');
  } finally {
    await other.dispose();
    await harness.dispose();
  }
});

test('an abort before store admission cannot leave an accepted sign-out without a target', async (t) => {
  const harness = await createOpenCodeHarness({ events: ['native-turn'], integrations: integrations(), providers },
    { options, driverConfiguration: { credentials: 'harness-login' } });
  t.after(harness.dispose);
  const controller = new AbortController();
  const result = port(harness.instance).signOut({ signal: controller.signal });
  controller.abort();
  const receipt = await result;
  assert.deepEqual([receipt.status, receipt.error?.code], ['failed', 'opencode_sign_out_unavailable']);
  assert.deepEqual(calls(harness.requests(), 'DELETE', '/api/credential/'), []);
});

test('an unknown connection after dispatch keeps confirmation tied to the original account', async (t) => {
  let removed = false;
  const harness = await createOpenCodeHarness({ events: ['native-turn'], integrations: integrations(), providers },
    { driverConfiguration: { credentials: 'harness-login' }, options: { ...options, async fetch(url, init) {
      const response = await fetch(url, init);
      if (init?.method === 'DELETE') removed = true;
      if (removed && new URL(String(url)).pathname === '/api/integration/openai') {
        removed = false;
        return Response.json({ data: { id: 'openai', connections: [{ type: 'future' }] } });
      }
      return response;
    } } });
  t.after(harness.dispose);
  const auth = port(harness.instance);
  assert.deepEqual(await auth.signOut(), { status: 'accepted' });
  switchDefaultToAnthropic(harness);
  assert.deepEqual(await auth.signOut(), { status: 'completed' });
  assert.deepEqual(calls(harness.requests(), 'DELETE', '/api/credential/'), ['/api/credential/cred_openai_key']);
});

for (const otherCaller of [false, true]) {
  test(`aborting during account selection leaves only a waiting caller authorized to remove (other caller=${otherCaller})`, async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const harness = await createOpenCodeHarness({ events: ['native-turn'], integrations: integrations(), providers },
      { driverConfiguration: { credentials: 'harness-login' }, options: { ...options, async fetch(url, init) {
        if (new URL(String(url)).pathname === '/api/integration/openai') {
          entered.resolve();
          await release.promise;
        }
        return fetch(url, init);
      } } });
    const controller = new AbortController();
    try {
      const auth = port(harness.instance);
      const result = auth.signOut({ signal: controller.signal });
      await Promise.race([entered.promise, Promise.resolve(result).then(() => assert.fail('The account lookup never started.'))]);
      const other = otherCaller ? auth.signOut() : undefined;
      controller.abort();
      const receipt = await result;
      assert.deepEqual([receipt.status, receipt.error?.code], ['failed', 'opencode_sign_out_unavailable']);
      release.resolve();
      if (other) assert.deepEqual(await other, { status: 'completed' });
      await harness.instance.dispose();
      assert.deepEqual(calls(harness.requests(), 'DELETE', '/api/credential/'), otherCaller ? ['/api/credential/cred_openai_key'] : []);
    } finally {
      release.resolve();
      await harness.dispose();
    }
  });
}

for (const keepWaiting of [true, false]) {
  test(`joined sign-out reports each late native outcome only when its last application caller leaves (waiting=${keepWaiting})`, async () => {
    const late: unknown[] = [];
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const harness = await createOpenCodeHarness({ events: ['native-turn'], integrations: integrations(), providers }, {
      driverConfiguration: { credentials: 'harness-login' },
      options: {
        onDiagnostic(entry) { if (entry.reasonCode === 'opencode_write_settled_unawaited') late.push([entry.operation, entry.outcome]); },
        async fetch(url, init) {
          const reply = await fetch(url, init);
          if (init?.method === 'DELETE') { entered.resolve(); await release.promise; }
          return reply;
        },
      },
    });
    try {
      const first = new AbortController();
      const second = new AbortController();
      const auth = port(harness.instance);
      const one = auth.signOut({ signal: first.signal });
      await entered.promise;
      const two = auth.signOut({ signal: second.signal });
      first.abort();
      if (!keepWaiting) second.abort();
      assert.equal((await one).status, 'accepted');
      release.resolve();
      assert.equal((await two).status, keepWaiting ? 'completed' : 'accepted');
      if (!keepWaiting) {
        await until(() => late.length === 1, 'the departed sign-out receipt');
        switchDefaultToAnthropic(harness);
        assert.deepEqual(await auth.signOut(), { status: 'completed' });
        assert.deepEqual(calls(harness.requests(), 'DELETE', '/api/credential/'), ['/api/credential/cred_openai_key']);
      }
    } finally {
      release.resolve();
      await harness.dispose();
    }
    assert.deepEqual(late, keepWaiting ? [] : [['credential.remove', 'answered']]);
  });
}
