// ------------------------------------------------------------------------------------------------
//                authStore.test.ts - Every instance on one OpenCode auth store shares one login and sign-out owner (D46, D47)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { createAttachedOpenCodeInstance, createOpenCodeAttachHarness } from './support/attachHarness.js';
import { calls, catalogs, completeLogin, integrations, login, options, outcome, port, providers, sameHome } from './support/authStoreFixtures.js';
import { createOpenCodeHarness, type OpenCodeHarness } from './support/harness.js';
import { createTransport } from './support/transport.js';

const CANCEL_FAILURES = 2;

for (const [ending, scenario] of [
  ['canceled', 'method missing'], ['expired', 'method missing'], ['canceled', 'method available'], ['canceled', 'process failure'],
] as const) {
  test(`a login that ends during preflight stays ${ending} (${scenario})`, async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const timeoutMs = 2_000;
    let checkedIntegration = false;
    const harness = await createOpenCodeAttachHarness({ events: ['native-turn'], integrations: integrations(), providers }, {
      options: { ...options, limits: { ...options.limits, ...(ending === 'expired' ? { loginTimeoutMs: timeoutMs } : {}) },
        async fetch(url, init) {
          const path = new URL(String(url)).pathname;
          if (scenario === 'process failure' && checkedIntegration && path === '/api/info') {
            entered.resolve();
            await release.promise;
            return new Response(null, { status: 503 });
          }
          const response = await fetch(url, init);
          if (path !== '/api/integration/openai') return response;
          checkedIntegration = true;
          if (scenario === 'process failure') return response;
          entered.resolve();
          await release.promise;
          if (scenario === 'method available') return response;
          const body = await response.json();
          body.data.methods = [];
          return Response.json(body);
        } },
    });
    const attemptId = 'login:end-during-preflight';
    const reader = login(harness.instance, attemptId);
    try {
      const starting = reader.next();
      await Promise.race([entered.promise, starting.then(() => assert.fail('The integration check never started.'))]);
      if (ending === 'canceled') assert.deepEqual(await port(harness.instance).cancel({ attemptId }), { status: 'canceled' });
      else await delay(timeoutMs + 20);
      const info = calls(harness.requests(), 'GET', '/api/info');
      release.resolve();
      assert.deepEqual(outcome(await starting), [ending]);
      assert.deepEqual(calls(harness.requests(), 'GET', '/api/info'), info, 'no further process lookup');
      assert.deepEqual(calls(harness.requests(), 'POST', '/api/integration/'), []);
      assert.equal((await reader.next()).done, true);
    } finally {
      release.resolve();
      await reader.return?.();
      await harness.dispose();
    }
  });
}

test('two instances attached to one OpenCode: a login on one refuses the other\'s login and sign-out until OpenCode confirms its cancel', async () => {
  const scenario = { events: ['native-turn' as const], integrations: integrations(), providers };
  const late: unknown[] = [];
  const harness = await createOpenCodeAttachHarness(scenario, { options: { ...options,
    onDiagnostic(entry) { if (entry.reasonCode === 'opencode_write_settled_unawaited') late.push(entry.operation); } } });
  const elsewhere = await createOpenCodeAttachHarness(scenario, { options });
  const second = await createAttachedOpenCodeInstance({ url: harness.server().url, options });
  const first = login(harness.instance, 'login:first');
  try {
    assert.deepEqual(outcome(await first.next()), ['awaiting_user']);
    assert.deepEqual(outcome(await login(second.instance, 'login:second').next()), ['failed', 'opencode_login_in_progress']);
    assert.deepEqual(calls(harness.requests(), 'POST', '/api/integration/openai/connect/oauth'), ['/api/integration/openai/connect/oauth']);
    const aborted = new AbortController();
    const blocked = port(second.instance).signOut({ signal: aborted.signal });
    aborted.abort();
    const refused = await blocked;
    assert.deepEqual([refused.status, refused.error?.code], ['failed', 'opencode_login_in_progress']);
    assert.deepEqual(calls(harness.requests(), 'DELETE', '/api/credential/'), [], 'no account is removed while a login may save one');

    const independent = login(elsewhere.instance, 'login:elsewhere');
    assert.deepEqual(outcome(await independent.next()), ['awaiting_user'], 'another server is another auth store');

    assert.deepEqual(await port(harness.instance).cancel({ attemptId: 'login:first' }), { status: 'canceled' }, 'OpenCode confirmed the cancel');
    assert.deepEqual(outcome(await first.next()), ['canceled']);
    assert.equal((await first.next()).done, true);
    const next = login(second.instance, 'login:next');
    assert.deepEqual(outcome(await next.next()), ['awaiting_user']);
    await port(second.instance).cancel({ attemptId: 'login:next' });
    await port(elsewhere.instance).cancel({ attemptId: 'login:elsewhere' });
    await Promise.all([next.return?.(), independent.return?.()]);
  } finally {
    await first.return?.();
    await second.dispose();
    await elsewhere.dispose();
    await harness.dispose();
  }
  assert.deepEqual(late, [], 'the reader received the attempt\'s outcome, and nothing else reports it');
});

test('an attempt OpenCode may still hold outlives the instance that started it: another instance on that server waits for its release', async () => {
  const harness = await createOpenCodeAttachHarness({ events: ['native-turn'], integrations: integrations(), providers,
    oauth: { 'openai:chatgpt-token-sharing': { dropStart: true } } }, { options });
  const first = await createAttachedOpenCodeInstance({ url: harness.server().url,
    options: { limits: { ...options.limits, disposeTimeoutMs: 500 } } });
  const second = await createAttachedOpenCodeInstance({ url: harness.server().url, options });
  try {
    await assert.rejects(login(first.instance, 'login:lost', 'openai:chatgpt-token-sharing').next(), { reasonCode: 'opencode_login_start_unconfirmed' });
    await assert.rejects(Promise.resolve(first.instance.dispose()), {
      message: 'opencode_instance_dispose_deadline_exceeded', owed: ['integration.connect.oauth'],
    });
    assert.deepEqual(outcome(await login(second.instance, 'login:blocked').next()), ['failed', 'opencode_login_in_progress']);
    await harness.server().stop();
    await harness.restartServer();
    const after = login(second.instance, 'login:after-restart');
    assert.deepEqual(outcome(await after.next()), ['awaiting_user'], 'the new OpenCode process holds no attempt');
    await port(second.instance).cancel({ attemptId: 'login:after-restart' });
    await after.return?.();
    await first.dispose();
  } finally {
    await second.dispose();
    await harness.dispose();
  }
});

test('disposing an instance whose login waits for the user keeps the store until OpenCode confirms the cancel', async () => {
  const late: unknown[] = [];
  const harness = await createOpenCodeAttachHarness({ events: ['native-turn'], integrations: integrations(), providers,
    oauth: { 'openai:chatgpt-browser': { cancelFailures: CANCEL_FAILURES } } }, { options });
  const first = await createAttachedOpenCodeInstance({ url: harness.server().url, options: { ...options,
    onDiagnostic(entry) { if (entry.reasonCode === 'opencode_write_settled_unawaited') late.push(entry.operation); },
  } });
  const second = await createAttachedOpenCodeInstance({ url: harness.server().url, options });
  try {
    const waiting = login(first.instance, 'login:disposed');
    assert.deepEqual(outcome(await waiting.next()), ['awaiting_user']);
    const following = waiting.next();
    await first.dispose();
    await assert.rejects(following, { name: 'AbortError' });
    assert.deepEqual(late, [], 'only disposal requested the cancel');
    assert.equal(calls(harness.requests(), 'DELETE', '/api/integration/openai/connect/oauth/').length, 1, 'the disposal sent OpenCode\'s cancel');
    assert.deepEqual(outcome(await login(second.instance, 'login:blocked').next()), ['failed', 'opencode_login_in_progress'],
      'OpenCode answered the disposal\'s cancel 503, so it may still hold the attempt');
    const after = login(second.instance, 'login:after-confirmed-cancel');
    assert.deepEqual(outcome(await after.next()), ['awaiting_user'], 'OpenCode confirmed a later cancel, so the store is free');
    await port(second.instance).cancel({ attemptId: 'login:after-confirmed-cancel' });
    await after.return?.();
  } finally {
    await second.dispose();
    await harness.dispose();
  }
});

test('unbound instances cannot assume the same sign-out target and invalidate their cached accounts together', async () => {
  const harness = await createOpenCodeAttachHarness({ events: ['native-turn'], integrations: integrations(), providers }, { options });
  const second = await createAttachedOpenCodeInstance({ url: harness.server().url, options });
  try {
    const state = second.instance.authenticationState!;
    assert.equal((await state.read()).status, 'authenticated');
    const [first, other] = await Promise.all([port(harness.instance).signOut(), port(second.instance).signOut()]);
    assert.deepEqual(first, { status: 'completed' });
    assert.deepEqual([other.status, other.error?.code], ['failed', 'opencode_sign_out_in_progress']);
    assert.deepEqual(calls(harness.requests(), 'DELETE', '/api/credential/'), ['/api/credential/cred_openai_key']);
    assert.equal((await state.read()).status, 'unauthenticated');
  } finally {
    await second.dispose();
    await harness.dispose();
  }
});

for (const change of ['multiple accounts', 'key', 'forgotten on cancel'] as const) {
  test(`an unbound native save invalidates account and catalog observations on every instance (${change})`, async () => {
    const transport = createTransport({ answer({ path, body }) {
      if (path !== '/api/integration/openai') return [];
      const { data } = body as { data: { connections: { id: string; method: string }[] } };
      const added = data.connections.find(({ id }) => id !== 'cred_openai_key');
      if (added && change === 'key') added.method = 'key';
      else if (added) data.connections.push({ ...added, id: 'cred_unrelated' });
      return [];
    } });
    const harness = await createOpenCodeHarness({ events: ['native-turn'], integrations: integrations(), providers,
      modelChanges: [{ models: [{ id: 'fresh', providerID: 'openai' }] }],
      oauth: { 'openai:chatgpt-browser': { polls: 0, outcome: 'complete', sweptOnCancel: change === 'forgotten on cancel' } } },
    { options: { ...options, fetch: transport.fetch }, driverConfiguration: { credentials: 'harness-login' } });
    const other = await sameHome(harness);
    const states = () => Promise.all([harness.instance, other.instance].map(async (instance) => (await instance.authenticationState!.read()).status));
    const attemptId = 'login:ambiguous';
    const attempt = login(harness.instance, attemptId);
    try {
      assert.deepEqual(await states(), ['authenticated', 'authenticated']);
      assert.deepEqual(outcome(await attempt.next()), ['awaiting_user']);
      if (change === 'forgotten on cancel') {
        assert.deepEqual(await port(harness.instance).cancel({ attemptId }), { status: 'canceled' });
      } else {
        assert.deepEqual(outcome(await attempt.next()), ['failed', 'opencode_login_unconfirmed']);
      }
      // The fixture applies a model change to the next probe only. Let the other instance consume it first.
      harness.armModelChange();
      const catalog = await other.instance.configuration!.listConfiguration();
      assert.deepEqual(await states(), ['unknown', 'unknown']);
      const model = catalog.fields.find((field) => field.key === 'model');
      assert.ok(model?.fieldKind === 'single_select' && model.options.some((option) => option.optionId === 'openai/fresh'));
      assert.equal((await port(harness.instance).signOut()).error?.code, 'opencode_sign_out_account_ambiguous');
      assert.deepEqual(calls(harness.requests(), 'DELETE', '/api/credential/'), []);
    } finally {
      await attempt.return?.();
      await other.dispose();
      await harness.dispose();
    }
  });
}

function pluginHarness(request = fetch) {
  return createOpenCodeHarness({ events: ['native-turn'], credentialRemovalFailures: 1,
    defaultModel: { id: 'model', providerID: 'corp' }, providers: { data: [{ id: 'corp', integrationID: 'corp' }] },
    integrations: { data: [{ id: 'corp', name: 'Company', methods: [{ type: 'oauth', id: 'work', label: 'Work' }], connections: [] }] },
    oauth: { 'corp:work': { polls: 0, outcome: 'complete' } } },
  { options: { ...options, fetch: request }, driverConfiguration: { credentials: 'harness-login' } });
}

/** The plugin reuses its saved credential id but reports another method to the next server. */
function changeMethod(harness: OpenCodeHarness, method: string | undefined) {
  const path = join(harness.root, 'bin', 'opencode-peer', 'accounts.json');
  const store = JSON.parse(readFileSync(path, 'utf8'));
  store.integrations.data[0].connections[0].method = method;
  writeFileSync(path, JSON.stringify(store));
}

test('an unsettled OAuth removal checks the original method even on an unbound retry from another instance', async () => {
  const harness = await pluginHarness();
  const second = await sameHome(harness);
  const removals = () => calls(harness.requests(), 'DELETE', '/api/credential/');
  try {
    await completeLogin(harness.instance, 'login:work', 'corp:work');
    const owner = port(harness.instance);
    const other = port(second.instance);
    assert.deepEqual(await owner.signOut(), { status: 'accepted' });
    const [original] = removals();
    assert.ok(original);
    const state = harness.instance.authenticationState!;
    assert.equal((await state.read()).status, 'authenticated');
    changeMethod(harness, 'key');
    assert.deepEqual(await other.signOut(), { status: 'accepted' });
    assert.equal((await state.read()).status, 'unknown');
    assert.deepEqual(await owner.signOut(), { status: 'accepted' });
    await harness.instance.dispose();
    assert.deepEqual(await other.signOut(), { status: 'accepted' });
    changeMethod(harness, undefined);
    assert.deepEqual(await other.signOut(), { status: 'accepted' });
    assert.deepEqual(removals(), [original]);
    assert.deepEqual(outcome(await login(second.instance, 'login:blocked', 'corp:work').next()), ['failed', 'opencode_sign_out_in_progress']);
    changeMethod(harness, 'oauth');
    assert.deepEqual(await other.signOut(), { status: 'completed' });
    assert.deepEqual(removals(), [original, original]);
  } finally {
    await second.dispose();
    await harness.dispose();
  }
});

test('an unbound key removal refuses a same-id OAuth join and a retry against a replacement', async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const harness = await pluginHarness(async (url, init) => {
    const response = await fetch(url, init);
    if (init?.method === 'DELETE') { entered.resolve(); await release.promise; }
    return response;
  });
  const second = await sameHome(harness);
  const removals = () => calls(harness.requests(), 'DELETE', '/api/credential/');
  try {
    await completeLogin(second.instance, 'login:work', 'corp:work');
    const unbound = port(harness.instance);
    const bound = port(second.instance);
    changeMethod(harness, 'key');
    const removal = Promise.resolve(unbound.signOut());
    await Promise.race([entered.promise, removal.then(() => assert.fail('The key removal never started.'))]);
    const joining = bound.signOut();
    release.resolve();
    assert.deepEqual(await removal, { status: 'accepted' });
    for (const result of [await joining, await bound.signOut()]) {
      assert.deepEqual([result.status, result.error?.code], ['failed', 'opencode_sign_out_in_progress']);
    }
    const [original] = removals();
    assert.ok(original);
    changeMethod(harness, 'oauth');
    assert.deepEqual(await unbound.signOut(), { status: 'accepted' });
    assert.deepEqual(removals(), [original]);
    changeMethod(harness, 'key');
    assert.deepEqual(await unbound.signOut(), { status: 'completed' });
    assert.deepEqual(removals(), [original, original]);
  } finally {
    release.resolve();
    await second.dispose();
    await harness.dispose();
  }
});

test('two bound instances sharing OpenCode cannot join or retry a sign-out for a different credential', async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const harness = await createOpenCodeAttachHarness({ events: ['native-turn'], integrations: integrations(), providers,
    credentialRemovalFailures: 1, oauth: { 'openai:chatgpt-browser': { polls: 0, outcome: 'complete' } } }, { options: { ...options, async fetch(url, init) {
    const response = await fetch(url, init);
    if (init?.method === 'DELETE') { entered.resolve(); await release.promise; }
    return response;
  } } });
  const second = await createAttachedOpenCodeInstance({ url: harness.server().url, options });
  try {
    await completeLogin(harness.instance, 'login:first-credential');
    await completeLogin(second.instance, 'login:second-credential');
    const firstAccount = port(harness.instance);
    const secondAccount = port(second.instance);
    const removal = Promise.resolve(firstAccount.signOut());
    const simultaneous = secondAccount.signOut();
    await Promise.race([entered.promise, removal.then(() => assert.fail('Sign-out ended before the expected removal.'))]);
    const overlapping = secondAccount.signOut();
    release.resolve();
    assert.deepEqual(await removal, { status: 'accepted' });
    const retry = secondAccount.signOut();
    for (const result of await Promise.all([simultaneous, overlapping, retry])) {
      assert.deepEqual([result.status, result.error?.code], ['failed', 'opencode_sign_out_in_progress']);
    }
    const removals = () => calls(harness.requests(), 'DELETE', '/api/credential/');
    const [original] = removals();
    assert.ok(original);
    assert.deepEqual(removals(), [original]);
    assert.deepEqual(await firstAccount.signOut(), { status: 'completed' });
    assert.deepEqual(removals(), [original, original], 'only the original credential was retried');
    assert.equal((await second.instance.authenticationState!.read()).status, 'authenticated');
    assert.deepEqual(await secondAccount.signOut(), { status: 'completed' });
    assert.equal(removals().length, 3);
    assert.equal(new Set(removals()).size, 2, 'the second instance removed its own account');
  } finally {
    release.resolve();
    await second.dispose();
    await harness.dispose();
  }
});

test('a late login-method probe cannot republish a signed-out credential', async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let hold = false;
  const harness = await createOpenCodeAttachHarness({ events: ['native-turn'], integrations: integrations(), providers,
    oauth: { 'openai:chatgpt-browser': { polls: 0, outcome: 'complete' } } }, { options: { ...options, async fetch(url, init) {
    const response = await fetch(url, init);
    if (hold && new URL(String(url)).pathname === '/api/integration') {
      hold = false;
      entered.resolve();
      await release.promise;
    }
    return response;
  } } });
  try {
    await completeLogin(harness.instance, 'login:late-methods');
    const auth = port(harness.instance);
    assert.ok(auth.listMethods);
    const state = harness.instance.authenticationState!;
    assert.equal((await state.read()).status, 'authenticated');
    hold = true;
    const methods = Promise.resolve(auth.listMethods());
    await Promise.race([entered.promise, methods.then(() => assert.fail('Method discovery skipped its required refresh.'))]);
    assert.deepEqual(await auth.signOut(), { status: 'completed' });
    release.resolve();
    await methods;
    assert.equal((await state.read()).status, 'unknown');
    const probes = () => calls(harness.requests(), 'GET', '/api/integration').length;
    const before = probes();
    await harness.instance.configuration!.listConfiguration();
    assert.ok(probes() > before, 'the stale settings did not become the new catalog');
  } finally {
    release.resolve();
    await harness.dispose();
  }
});

for (const native of [true, false]) {
  test(`pre-aborted authentication calls send nothing through the ${native ? 'direct' : 'validated'} driver`, async () => {
    let requests = 0;
    const harness = await createOpenCodeHarness({ events: ['native-turn'], integrations: integrations(), providers },
      { native, driverConfiguration: { credentials: 'harness-login' }, options: { fetch(url, init) {
        requests++;
        return fetch(url, init);
      } } });
    const before = requests;
    try {
      const auth = port(harness.instance);
      const signal = AbortSignal.abort();
      const aborted = { name: 'AbortError' };
      const attemptId = 'login:test-value-0000';
      const { listMethods } = auth;
      assert.ok(listMethods);
      await assert.rejects(async () => auth.signOut({ signal }), aborted);
      await assert.rejects(async () => listMethods({ signal }), aborted);
      await assert.rejects(async () => auth.cancel({ attemptId, signal }), aborted);
      await assert.rejects(auth.start({ signal, attemptId, flow: 'browser' })[Symbol.asyncIterator]().next(), aborted);
    } finally {
      await harness.dispose();
    }
    assert.equal(requests, before);
  });
}

test('cancel after a completed login returns the attempt\'s outcome even if the caller immediately aborts', async () => {
  const harness = await createOpenCodeHarness({ events: ['native-turn'], integrations: catalogs.integrations,
    oauth: { 'openai:chatgpt-browser': { polls: 2, outcome: 'complete' } } }, { driverConfiguration: { credentials: 'harness-login' }, options });
  try {
    const iterator = login(harness.instance, 'login:test-value-0000');
    assert.deepEqual(outcome(await iterator.next()), ['awaiting_user']);
    assert.deepEqual(outcome(await iterator.next()), ['completed']);
    const controller = new AbortController();
    const receipt = port(harness.instance).cancel({ attemptId: 'login:test-value-0000', signal: controller.signal });
    controller.abort();
    // OpenCode saved the account: a cancel of the attempt that ended so is its definitive `completed` (the 08:00 ruling).
    assert.deepEqual(await receipt, { status: 'completed' });
    assert.deepEqual(calls(harness.requests(), 'DELETE', '/api/integration/'), []);
  } finally {
    await harness.dispose();
  }
});

test('cancel aborted at native dispatch reports its eventual answer once', async () => {
  const controller = new AbortController();
  const late: unknown[] = [];
  const harness = await createOpenCodeHarness({ events: ['native-turn'], integrations: catalogs.integrations,
    oauth: { 'openai:chatgpt-browser': { polls: 100, outcome: 'complete' } } }, { driverConfiguration: { credentials: 'harness-login' }, options: { ...options,
    onDiagnostic(entry) { if (entry.reasonCode === 'opencode_write_settled_unawaited') late.push([entry.operation, entry.outcome]); },
    fetch(url, init) {
      const reply = fetch(url, init);
      if (init?.method === 'DELETE') controller.abort();
      return reply;
    },
  } });
  const iterator = login(harness.instance, 'login:test-value-0000');
  try {
    assert.deepEqual(outcome(await iterator.next()), ['awaiting_user']);
    assert.equal((await port(harness.instance).cancel({ attemptId: 'login:test-value-0000', signal: controller.signal })).status, 'accepted');
    assert.deepEqual(outcome(await iterator.next()), ['canceled']);
  } finally {
    await iterator.return?.();
    await harness.dispose();
  }
  assert.deepEqual(late, []);
});

test('cancel while OpenCode lists the pre-login accounts prevents the OAuth start', async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const harness = await createOpenCodeHarness({ events: ['native-turn'], integrations: catalogs.integrations }, {
    driverConfiguration: { credentials: 'harness-login' },
    options: { async fetch(url, init) {
      const response = await fetch(url, init);
      if (new URL(String(url)).pathname === '/api/integration/openai') {
        entered.resolve();
        await release.promise;
      }
      return response;
    } },
  });
  const id = 'login:test-value-0000';
  const iterator = login(harness.instance, id);
  try {
    const starting = iterator.next();
    await entered.promise;
    const controller = new AbortController();
    const cancel = port(harness.instance).cancel({ attemptId: id, signal: controller.signal });
    controller.abort();
    assert.deepEqual(await cancel, { status: 'accepted' });
    release.resolve();
    assert.deepEqual(outcome(await starting), ['canceled']);
    assert.deepEqual(calls(harness.requests(), 'POST', '/api/integration/openai/connect/oauth'), []);
  } finally {
    release.resolve();
    await iterator.return?.();
    await harness.dispose();
  }
});
