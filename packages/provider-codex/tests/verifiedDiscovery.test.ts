// ------------------------------------------------------------------------------------------------
//                verifiedDiscovery.test.ts - Fresh Codex account and catalog observations on one owned probe
// ------------------------------------------------------------------------------------------------

import { guardedHome } from './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { symlink, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { parseAgentInstanceId } from '@agen-ai/agent-protocol';

import { CODEX_EFFECTIVE_CONFIGURATION } from '../src/testing/index.js';
import { settleWithin, waitUntil } from './support/providerExecutionReader.js';
import { sentRequests } from './support/seamsInstance.js';
import { verificationAccount, verificationModels } from './support/verificationPeer.js';
import { createVerifiedInstance } from './support/verifiedInstance.js';

const unavailable = (reason: string) => ({ kind: 'unavailable', reason });

test('a native ChatGPT probe without a home cannot issue an approval binding', async (t) => {
  const { peer, discover } = await createVerifiedInstance(t, { reads: { initialize: () => ({ result: {} }) } });
  assert.deepEqual(await discover(), unavailable('route_unverified'));
  assert.equal(peer.writes('account/read').length, 0);
  peer.assertClosed();
});

test('a trimmed launch path cannot authorize login at a different home', async (t) => {
  const real = process.env.CODEX_HOME!;
  const { peer, discover } = await createVerifiedInstance(t, {
    key: true, options: { homePath: real + ' ' }, reads: { initialize: () => ({ result: { codexHome: real } }) },
  });
  assert.deepEqual(await discover(), unavailable('route_unverified'));
  assert.equal(peer.writes('account/login/start').length, 0);
});

test('a new home under a symlinked parent may be created at launch and reported by its real path', async (t) => {
  const root = guardedHome()!;
  const alias = join(root, 'parent-alias');
  const real = join(root, 'new-home');
  await symlink(root, alias, 'dir');
  const { discover, peer } = await createVerifiedInstance(t, {
    key: true, options: { homePath: join(alias, 'new-home') },
    reads: { initialize: () => {
      mkdirSync(real);
      return { result: { codexHome: real } };
    } },
  });
  assert.equal((await discover()).kind, 'verified');
  assert.equal(peer.writes('account/login/start').length, 1);
});

test('retargeting the same launch path cannot authorize a new home on a later probe', async (t) => {
  const root = guardedHome()!;
  const alias = join(root, 'home-alias');
  await symlink(root, alias, 'dir');
  const { discover, peer } = await createVerifiedInstance(t, { key: true, options: { homePath: alias } });
  assert.equal((await discover()).kind, 'verified');
  await unlink(alias);
  await symlink(process.env.CODEX_HOME!, alias, 'dir');
  assert.deepEqual(await discover(), unavailable('route_unverified'));
  assert.equal(peer.writes('account/login/start').length, 1);
  peer.assertClosed();
});

/** Only the first discovery waits. A second discovery can complete on its own connection. */
async function holdLastPage(t: TestContext, input: Parameters<typeof createVerifiedInstance>[1] = {}) {
  const release = Promise.withResolvers<void>();
  t.after(() => release.resolve());
  const fixture = await createVerifiedInstance(t, { ...input, reads: {
    ...input.reads,
    'model/list': (call) => {
      const page = verificationModels(call);
      return page && call.index === 0 && call.params.cursor === 'next' ? { ...page, after: release.promise } : page;
    },
  } });
  const controller = new AbortController();
  const pending = fixture.discover(controller.signal);
  await waitUntil(() => fixture.peer.writes('model/list').some(({ params }) => params?.cursor === 'next'), 'the second model page');
  return { ...fixture, pending, release: release.resolve, cancel: () => controller.abort() };
}

test('simultaneous discoveries have independent probes, opaque bindings and cleanup', async (t) => {
  const run = await holdLastPage(t, {
    options: { now: () => new Date('2026-12-27T00:00:00Z') },
    reads: { 'account/read': ({ index }) => ({ result: verificationAccount(`user-${index}`, 'workspace-one') }) },
  });
  const second = await settleWithin(run.discover(), 'a second independent discovery');
  assert.equal(second.kind, 'verified');
  assert.deepEqual(run.peer.processes.map((child) => [child.purpose, child.closed()]), [['probe', false], ['probe', true]]);
  run.release();
  const first = await settleWithin(run.pending, 'the first discovery');
  assert.equal(first.kind, 'verified');
  assert.notEqual(first.binding, second.binding);
  assert.deepEqual(first.catalog, second.catalog);
  for (const { scripted } of run.peer.processes) {
    const requests = sentRequests(scripted);
    assert.deepEqual(requests.map(([method]) => method).filter((method) => ['account/read', 'model/list'].includes(method)),
      ['account/read', 'model/list', 'model/list', 'account/read']);
    const methods = requests.map(([method]) => method);
    for (const check of ['config/read', 'modelProvider/list']) {
      assert.ok(methods.includes(check) && methods.indexOf(check) < methods.indexOf('model/list'));
      assert.ok(methods.lastIndexOf(check) > methods.lastIndexOf('model/list'));
    }
  }
  assert.ok(run.peer.writes('account/read').every(({ params }) => params?.refreshToken === false));
  assert.ok(run.peer.writes('config/read').every(({ params }) => params?.cwd === run.workingDirectory));
  run.peer.assertClosed();
});

test('host catalog reads and discovery never reuse a previous menu when the second page fails', async (t) => {
  let unavailablePage = false;
  const { instance, discover, peer } = await createVerifiedInstance(t, {
    options: { now: () => new Date('2026-12-27T00:00:00Z') },
    reads: { 'model/list': (call) => unavailablePage && call.params.cursor === 'next'
      ? { error: { code: -32603, message: 'private native failure' } }
      : verificationModels(call) },
  });
  const result = await discover();
  assert.equal(result.kind, 'verified');
  const list = async () => instance.configuration!.listConfiguration();
  assert.deepEqual(await list(), result.catalog);
  unavailablePage = true;
  await assert.rejects(list(), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.doesNotMatch(error.message, /private native failure/u);
    return true;
  });
  assert.deepEqual(await discover(), unavailable('catalog_incomplete'));
  assert.equal(peer.processes.length, 4);
});

for (const key of [false, true]) {
  test(`verified ${key ? 'key' : 'ChatGPT'} discovery leaves the account, authority and launch paths private`, async (t) => {
    const diagnostics: unknown[] = [];
    const account = verificationAccount('user-private', 'workspace-private');
    const { discover, peer, workingDirectory } = await createVerifiedInstance(t, {
      key, options: { onDiagnostic: (notice) => { diagnostics.push(notice); } },
      reads: { 'account/read': () => key ? undefined : {
        result: { ...account, account: { ...account.account, email: 'synthetic@example.invalid' } },
      } },
    });
    const result = await discover();
    assert.equal(result.kind, 'verified');
    assert.equal(result.route, key ? 'api_key' : 'chatgpt');
    assert.equal(Object.isFrozen(result.binding), true);
    assert.deepEqual(Reflect.ownKeys(result.binding), []);
    const published = JSON.stringify({ result, diagnostics });
    assert.doesNotMatch(published, /user-private|workspace-private|synthetic@example|private-revision|sk-synthetic|[a-f0-9]{64}/iu);
    assert.equal(published.includes(workingDirectory) || published.includes(guardedHome()!), false);
    assert.equal(peer.writes('account/login/start').length, key ? 1 : 0);
    assert.equal(peer.writes('thread/start').length, 0);
  });
}

test('a model ID echoing the private workspace cannot become a public choice', async (t) => {
  const workspace = '71e26423-5fba-4d66-b310-01c1ae1793ad';
  const model = `custom-${workspace}`;
  const { discover } = await createVerifiedInstance(t, { reads: {
    'account/read': () => ({ result: verificationAccount('user-test-synthetic-private', workspace) }),
    'model/list': () => ({ result: {
      data: [{ ...CODEX_EFFECTIVE_CONFIGURATION.modelList.data[0], id: model, model }], nextCursor: null,
    } }),
  } });
  assert.deepEqual(await discover(), unavailable('catalog_incomplete'));
});

for (const [change, changed, reason] of [
  ['a changed user', verificationAccount('user-two', 'workspace-one'), 'account_changed'],
  ['a changed workspace', verificationAccount('user-one', 'workspace-two'), 'account_changed'],
  ['a missing workspace', verificationAccount('user-one', null), 'identity_unavailable'],
] as const) {
  test(`same-plan discovery rejects ${change} after paging`, async (t) => {
    const { discover, peer } = await createVerifiedInstance(t, { reads: {
      'account/read': ({ count }) => ({ result: count === 1 ? verificationAccount('user-one', 'workspace-one') : changed }),
    } });
    assert.deepEqual(await discover(), unavailable(reason));
    assert.deepEqual(peer.writes('model/list').map(({ params }) => params?.cursor), [undefined, 'next']);
  });
}

test('a stored API key cannot stand in for a native ChatGPT login', async (t) => {
  const { discover, peer } = await createVerifiedInstance(t, { reads: {
    'account/read': () => ({ result: { account: { type: 'apiKey' }, requiresOpenaiAuth: true } }),
  } });
  assert.deepEqual(await discover(), unavailable('identity_unavailable'));
  assert.equal(peer.writes('model/list').length, 0);
});

test('an unchanged provider name cannot hide a different destination after paging', async (t) => {
  const { discover } = await createVerifiedInstance(t, { reads: {
    'modelProvider/list': ({ count }) => ({ result: {
      defaultProviderId: 'openai', canChangeDefault: false, data: [{
        id: 'openai', name: 'OpenAI', canEdit: false, settings: { type: 'openai' },
        baseUrl: count === 1 ? null : 'https://private.invalid/v1',
      }],
    } }),
  } });
  assert.deepEqual(await discover(), unavailable('route_unverified'));
});

test('an account change and return during paging invalidates even identical account snapshots', async (t) => {
  const { peer, release, pending } = await holdLastPage(t);
  const { scripted } = peer.processes[0]!;
  scripted.push({ method: 'account/updated', params: { authMode: null, planType: null } });
  scripted.push({ method: 'account/updated', params: { authMode: 'chatgpt', planType: 'plus' } });
  release();
  assert.deepEqual(await pending, unavailable('account_changed'));
});

test('an unavailable or failing authority never launches Codex or exposes the callback error', async (t) => {
  let fail = false;
  const { peer, discover } = await createVerifiedInstance(t, { options: {
    readAuthority() {
      if (fail) throw new Error('private-revision');
      return null;
    },
  } });
  assert.deepEqual(await discover(), unavailable('authority_unavailable'));
  fail = true;
  assert.deepEqual(await discover(), unavailable('authority_unavailable'));
  assert.equal(peer.processes.length, 0);
});

test('a revoked key revision cannot complete discovery or be sent again under another revision', async (t) => {
  let revision = 'private-original';
  const run = await holdLastPage(t, { key: true, options: { readAuthority: () => revision } });
  revision = 'private-replacement';
  run.release();
  assert.deepEqual(await run.pending, unavailable('account_changed'));
  assert.deepEqual(await run.discover(), unavailable('account_changed'));
  assert.equal(run.peer.writes('account/login/start').length, 1);
});

test('a revision revoked during initialization prevents the first key handoff', async (t) => {
  let revision = 'private-original';
  const { discover, peer } = await createVerifiedInstance(t, {
    key: true, options: { readAuthority: () => revision },
    reads: { initialize: () => { revision = 'private-replacement'; return undefined; } },
  });
  assert.deepEqual(await discover(), unavailable('account_changed'));
  assert.equal(peer.writes('initialize').length, 1);
  assert.equal(peer.writes('account/login/start').length, 0);
});

test('a refused launch override neither claims an instance ID nor redirects a later discovery', async (t) => {
  const { controller, definition, workingDirectory, peer } = await createVerifiedInstance(t);
  const instanceId = parseAgentInstanceId('second-instance');
  for (const name of ['CODEX_ACCESS_TOKEN', 'OPENAI_BASE_URL']) {
    await assert.rejects(async () => controller.driver.materialize({
      ...definition, instanceId, driverConfiguration: { ...definition.driverConfiguration, env: { [name]: 'private-override' } },
    }), TypeError);
  }
  assert.deepEqual(await controller.discover({ instanceId, workingDirectory }), unavailable('instance_unavailable'));
  assert.equal(peer.processes.length, 0);
  const recovered = await controller.driver.materialize({ ...definition, instanceId });
  try {
    assert.equal((await controller.discover({ instanceId, workingDirectory })).kind, 'verified');
  } finally {
    await recovered.dispose();
  }
});

test('duplicate live IDs, unknown IDs and noncanonical directories cannot redirect discovery', async (t) => {
  const { controller, definition, instanceId, workingDirectory, peer, discover } = await createVerifiedInstance(t);
  await assert.rejects(async () => controller.driver.materialize(definition));
  assert.deepEqual(await controller.discover({ instanceId: parseAgentInstanceId('unknown'), workingDirectory }),
    unavailable('instance_unavailable'));
  assert.deepEqual(await controller.discover({ instanceId, workingDirectory: workingDirectory + '/.' }),
    unavailable('instance_unavailable'));
  assert.equal(peer.processes.length, 0);
  assert.equal((await discover()).kind, 'verified');
});

test('disposal retires discovery while a page is pending, joins the probe and prevents a new spawn', async (t) => {
  const run = await holdLastPage(t);
  await settleWithin(run.instance.dispose(), 'disposal with an outstanding page');
  run.peer.assertClosed();
  run.release();
  assert.deepEqual(await run.pending, unavailable('instance_unavailable'));
  assert.deepEqual(await run.discover(), unavailable('instance_unavailable'));
  assert.equal(run.peer.processes.length, 1);
});

for (const reason of ['canceled', 'timed_out'] as const) {
  test(`a ${reason.replace('_', ' ')} discovery releases the probe without waiting for the final page`, async (t) => {
    const run = await holdLastPage(t, { options: { limits: { requestTimeoutMs: reason === 'timed_out' ? 500 : 10_000 } } });
    if (reason === 'canceled') run.cancel();
    assert.deepEqual(await settleWithin(run.pending, 'discovery to settle'), unavailable(reason));
    await waitUntil(() => run.peer.processes[0]!.scripted.killed(), 'the canceled probe to stop');
    run.peer.assertClosed();
    run.release();
    assert.equal((await run.discover()).kind, 'verified');
    assert.equal(run.peer.processes.length, 2);
  });
}

for (const phase of ['before first account receipt', 'after first account receipt'] as const) {
  test(`a matching startup notification ${phase} has the correct account boundary`, async (t) => {
    const held = Promise.withResolvers<void>();
    t.after(() => held.resolve());
    const method = phase === 'before first account receipt' ? 'account/read' : 'model/list';
    const { peer, discover } = await createVerifiedInstance(t, { reads: {
      'account/read': () => ({ result: verificationAccount('user-one', 'workspace-one'),
        ...(method === 'account/read' && { after: held.promise }) }),
      'model/list': (call) => ({ ...verificationModels(call)!, after: held.promise }),
    } });
    const result = discover();
    await waitUntil(() => peer.writes(method).length === 1, method);
    peer.processes[0]!.scripted.push({ method: 'account/updated', params: { authMode: 'chatgpt', planType: 'plus' } });
    held.resolve();
    if (method === 'account/read') assert.equal((await result).kind, 'verified');
    else assert.deepEqual(await result, unavailable('account_changed'));
  });
}

test('returning to the same account during the opening cannot establish a verified baseline', async (t) => {
  const held = Promise.withResolvers<void>();
  t.after(() => held.resolve());
  const { peer, discover } = await createVerifiedInstance(t, { reads: {
    'configRequirements/read': () => ({ result: { requirements: {} }, after: held.promise }),
  } });
  const result = discover();
  await waitUntil(() => peer.writes('configRequirements/read').length === 1, 'opening');
  for (const authMode of [null, 'chatgpt']) {
    peer.processes[0]!.scripted.push({ method: 'account/updated', params: { authMode, planType: null } });
  }
  held.resolve();
  assert.deepEqual(await result, unavailable('account_changed'));
  assert.equal(peer.writes('model/list').length, 0);
});

test('canceling a verified configuration list returns the caller reason while disposal owns the probe', async (t) => {
  const held = Promise.withResolvers<void>();
  t.after(() => held.resolve());
  const { instance, peer } = await createVerifiedInstance(t, {
    options: { limits: { terminationGracePeriodMs: 50, terminationKillWaitMs: 50 } },
    reads: { 'model/list': (call) => ({ ...verificationModels(call)!, after: held.promise }) },
  });
  const controller = new AbortController();
  const pending = instance.configuration!.listConfiguration({ signal: controller.signal });
  await waitUntil(() => peer.writes('model/list').length === 1, 'the pending configuration list');
  const child = peer.processes[0]!;
  const allowShutdown = child.scripted.ignoreShutdown();
  try {
    const reason = new Error('listing abandoned');
    controller.abort(reason);
    await assert.rejects(Promise.resolve(pending), (error: unknown) => error === reason);
    assert.equal(child.closed(), false);
  } finally {
    allowShutdown();
    await instance.dispose();
  }
  peer.assertClosed();
});

test('a probe that cannot shut down withholds the binding and stays owned for retry', async (t) => {
  const run = await holdLastPage(t, { options: { limits: { terminationGracePeriodMs: 5, terminationKillWaitMs: 5 } } });
  const probe = run.peer.processes[0]!.scripted;
  const allowShutdown = probe.ignoreShutdown();
  try {
    run.release();
    assert.deepEqual(await run.pending, unavailable('instance_unavailable'));
    assert.equal(probe.killed(), false);
  } finally {
    allowShutdown();
    await run.instance.dispose();
  }
  run.peer.assertClosed();
});

test('a native error cannot copy the private home into verified diagnostics', async (t) => {
  const notices: unknown[] = [];
  const { discover } = await createVerifiedInstance(t, {
    options: { onDiagnostic: (notice) => { notices.push(notice); } },
    reads: { 'config/read': () => ({ error: { code: -32603, message: 'private-unavailable' } }) },
  });
  assert.equal((await discover()).kind, 'unavailable');
  assert.ok(notices.length);
  assert.equal(JSON.stringify(notices).includes(guardedHome()!), false);
  assert.doesNotMatch(JSON.stringify(notices), /private-unavailable/u);
});

test('native labels cannot repeat the private host revision', async (t) => {
  const { discover } = await createVerifiedInstance(t, { reads: {
    'model/list': () => ({ result: { data: [
      { ...CODEX_EFFECTIVE_CONFIGURATION.modelList.data[0], displayName: 'model-private-revision' },
    ], nextCursor: null } }),
  } });
  assert.deepEqual(await discover(), unavailable('catalog_incomplete'));
});

for (const fault of ['cycle', 'refusal'] as const) {
  test(`an incomplete permission profile list prevents discovery on ${fault}`, async (t) => {
    const { discover } = await createVerifiedInstance(t, { reads: {
      'permissionProfile/list': ({ count }) => count === 2 && fault === 'refusal'
        ? { error: { code: -32603, message: 'unavailable' } }
        : { result: { data: [], nextCursor: 'same' } },
    } });
    assert.deepEqual(await discover(), unavailable('catalog_incomplete'));
  });
}

test('a numeric host revision is independent of digits in native model names', async (t) => {
  const { discover } = await createVerifiedInstance(t, { options: { readAuthority: () => '1' } });
  assert.equal((await discover()).kind, 'verified');
});

test('conflicting permission eligibility on different pages cannot offer the profile', async (t) => {
  const { discover } = await createVerifiedInstance(t, { reads: {
    'permissionProfile/list': ({ count }) => ({
      result: { data: [{ id: 'qa-profile', allowed: count === 1 }], nextCursor: count === 1 ? 'next' : null },
    }),
  } });
  assert.deepEqual(await discover(), unavailable('catalog_incomplete'));
});

test('oversized native account evidence refuses discovery instead of dropping protected values', async (t) => {
  const account = verificationAccount('user-one', 'workspace-one');
  const { discover, peer } = await createVerifiedInstance(t, { reads: {
    'account/read': () => ({ result: { ...account, account: { ...account.account, email: 'x'.repeat(70_000) } } }),
  } });
  assert.deepEqual(await discover(), unavailable('identity_unavailable'));
  assert.equal(peer.writes('model/list').length, 0);
  peer.assertClosed();
});
