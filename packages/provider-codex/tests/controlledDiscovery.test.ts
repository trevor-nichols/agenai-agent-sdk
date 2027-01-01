// ------------------------------------------------------------------------------------------------
//                controlledDiscovery.test.ts - Discovery against a changing native directory - Dependencies: controlledPeer
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import { parseCodexControlReceipt } from '../src/index.js';
import type { CodexJsonObject, CodexJsonValue } from '../src/node/protocol.js';
import { absent, configuration, controls, model, pair, secondModel, settings } from './support/controlledPeer.js';
import { settleWithin, waitUntil } from './support/providerExecutionReader.js';
import { submit } from './support/verifiedSession.js';

test('a fresh probe keeps dispatch names, future efforts, tiers and preset dependencies separate from picker IDs', async (t) => {
  const { available, peer, workingDirectory } = await controls(t);
  const discovery = await available();
  const { menu } = discovery;
  assert.ok(Object.isFrozen(menu.models[0]?.supportedReasoningEfforts));
  assert.equal(menu.models.length, 2);
  const luna = menu.models.find((row) => row.id === model.id);
  assert.equal(luna?.model, model.model);
  assert.equal(luna?.defaultReasoningEffort, 'medium');
  assert.ok(luna?.supportedReasoningEfforts.includes('future'));
  assert.equal(Object.hasOwn(luna, 'effortOrder'), false);
  assert.equal(Object.hasOwn(luna, 'modalities'), false);
  assert.ok(luna.serviceTiers.includes('default'));
  assert.ok(luna.serviceTiers.includes('priority'));
  assert.equal(luna.defaultServiceTier, 'priority');
  assert.equal(luna.multiAgentVersion, 'v2');
  assert.equal(menu.collaborationModes.find((preset) => preset.mode === 'plan')?.reasoningEffort, 'medium');
  assert.doesNotMatch(JSON.stringify(discovery), /user-one|workspace-one|private-fixture|private-revision|sha256:/u);

  assert.ok(peer.writes('model/list').length >= 2);
  for (const { params } of peer.writes('model/list')) {
    assert.equal(params?.includeHidden, false);
    assert.equal(params.modelProvider, 'openai');
  }
  // The credential read is separate from the two source checks surrounding the menu.
  assert.ok(peer.writes('config/read').filter(({ params }) => params?.includeLayers === true).length >= 2);
  for (const { params } of peer.writes('config/read')) assert.equal(params?.cwd, workingDirectory);
  assert.equal(peer.writes('permissionProfile/list')[0]?.params?.cwd, workingDirectory);
  assert.equal(peer.writes('experimentalFeature/list')[0]?.params?.compact, false);
  for (const method of ['account/read', 'modelProvider/list', 'configRequirements/read', 'modelProvider/capabilities/read']) {
    assert.ok(peer.writes(method).length, method);
  }
  for (const method of ['account/login/start', 'thread/start', 'turn/start', 'config/value/write', 'config/batchWrite']) {
    assert.equal(peer.writes(method).length, 0, method);
  }
  peer.assertClosed();
});

test('missing optional reads remove only dependent choices', async (t) => {
  const { choose, controller, peer } = await controls(t, { reads: {
    'collaborationMode/list': absent, 'permissionProfile/list': absent,
    'modelProvider/capabilities/read': absent, 'experimentalFeature/list': absent,
  } });
  const input = await choose();
  const { menu } = input.discovery;
  assert.deepEqual(menu.collaborationModes, []);
  assert.deepEqual(menu.permissionProfiles, []);
  assert.deepEqual(menu.webSearchModes, []);
  assert.deepEqual(Object.keys(menu.features), []);
  assert.equal(controller.prepare(input).kind, 'ready');
  assert.equal(peer.writes('thread/start').length, 0);
});

for (const fault of ['missing policy', 'missing body', 'missing layer version', 'missing origins', 'wrong provider'] as const) {
  test(`discovery refuses ${fault} without probing a thread`, async (t) => {
    const { result } = configuration();
    const { discover, peer } = await controls(t, { reads: {
      'configRequirements/read': () => fault === 'missing policy' ? absent() : fault === 'missing body' ? { result: {} } : undefined,
      'config/read': () => {
        if (fault === 'missing layer version') return { result: { ...result, layers: result.layers.map(({ name, config }) => ({ name, config })) } };
        if (fault === 'missing origins') return { result: { config: result.config, layers: result.layers } };
        if (fault === 'wrong provider') return configuration({ values: { model_provider: 'foreign' } });
        return { result };
      },
    } });
    assert.equal((await discover()).kind, 'unavailable');
    assert.equal(peer.writes('thread/start').length, 0);
    peer.assertClosed();
  });
}

for (const fault of ['hidden', 'duplicate default', 'alias collision', 'missing effort', 'loop', 'long cursor', 'second page error', 'changed'] as const) {
  test(`an invalid second model page never publishes a partial menu (${fault})`, async (t) => {
    const { discover, peer } = await controls(t, { reads: {
      'model/list': ({ params }) => {
        if (!params.cursor) return { result: { data: [model], nextCursor: 'next' } };
        if (fault === 'second page error') return { error: { code: -32603, message: 'private backend detail' } };
        const row = {
          ...secondModel, hidden: fault === 'hidden', isDefault: fault === 'duplicate default',
          ...(fault === 'alias collision' && { id: model.model }),
          ...(fault === 'missing effort' && { defaultReasoningEffort: 'absent' }),
        };
        return {
          before: fault === 'changed' ? [{ method: 'model/list/changed', params: {} }] : [],
          result: { data: [row], nextCursor: fault === 'loop' ? 'next' : fault === 'long cursor' ? 'x'.repeat(4097) : null },
        };
      },
    } });
    const result = await discover();
    assert.equal(result.kind, 'unavailable');
    assert.doesNotMatch(JSON.stringify(result), /private backend detail/u);
    assert.equal(peer.writes('model/list').length, 2);
    peer.assertClosed();
  });
}

for (const conflict of ['first page', 'second page', 'before opening', 'before input'] as const) {
  test(`overlapping model pages must agree on effort order (${conflict})`, async t => {
    const efforts = model.supportedReasoningEfforts.map(row => row.reasoningEffort);
    const catalog = JSON.stringify({ models: [{
      slug: pair.model, visibility: 'list', supported_in_api: true, input_modalities: model.inputModalities,
      supported_reasoning_levels: efforts.map(effort => ({ effort })), default_reasoning_level: model.defaultReasoningEffort,
      shell_type: 'unified_exec', support_verbosity: true, supports_reasoning_summary_parameter: true,
    }] });
    let drift = false;
    const { discover, approve, adapter, peer } = await controls(t, {
      readModelCatalog: () => catalog,
      reads: {
        'model/list': ({ params }) => {
          const first = params.cursor == null;
          const reverse = first ? conflict === 'first page' : conflict === 'second page' || drift;
          const row = reverse ? { ...model, supportedReasoningEfforts: model.supportedReasoningEfforts.toReversed() } : model;
          return { result: { data: [row], nextCursor: first ? 'next' : null } };
        },
      },
    });
    if (conflict === 'first page' || conflict === 'second page') {
      assert.equal((await discover()).kind, 'unavailable');
      assert.equal(peer.writes('model/list').length, 2);
    } else {
      // Identical overlapping rows must still allow the original pair to qualify.
      const { launch, input } = await approve({ ...pair, summary: 'auto' });
      const session = conflict === 'before input' ? await adapter.createSession(input) : undefined;
      drift = true;
      if (session) {
        await assert.rejects(submit(session));
        await session.close({ reason: 'other' });
      } else await assert.rejects(async () => adapter.createSession(input));
      assert.equal(launch.receipt().send, 'refused');
    }
    assert.equal(peer.writes('thread/start').length, conflict === 'before input' ? 1 : 0);
    assert.equal(peer.writes('turn/start').length, 0);
  });
}

test('null requirements, no constrained keys and an explicitly empty approval list are distinct', async (t) => {
  const policies: CodexJsonValue[] = [null, {}, { allowedApprovalPolicies: [] }];
  for (const requirements of policies) {
    const { choose, controller, peer } = await controls(t, { reads: {
      'configRequirements/read': () => ({ result: { requirements } }),
    } });
    const input = await choose();
    const denied = requirements !== null && typeof requirements === 'object' && 'allowedApprovalPolicies' in requirements;
    assert.deepEqual(input.discovery.menu.approvalPolicies, denied ? [] : ['on-request', 'never']);
    assert.equal(controller.prepare(input).kind, denied ? 'rejected' : 'ready');
    assert.equal(peer.writes('thread/start').length, 0);
  }
});

test('a managed policy intersects native modes and profile eligibility before preparation', async (t) => {
  const { choose, controller } = await controls(t, { reads: {
    'configRequirements/read': () => ({ result: { requirements: {
      allowedApprovalPolicies: ['on-request'], allowedApprovalsReviewers: ['user'],
      allowedSandboxModes: ['read-only'], allowedPermissionProfiles: { ':workspace': false, ':read-only': true },
    } } }),
  } });
  const input = await choose();
  const { menu } = input.discovery;
  assert.deepEqual(menu.approvalPolicies, ['on-request']);
  assert.deepEqual(menu.approvalsReviewers, ['user']);
  assert.deepEqual(menu.sandboxModes, ['read-only']);
  assert.deepEqual(menu.permissionProfiles, [':read-only']);
  assert.equal(controller.prepare({ ...input, selection: { ...pair, approvalPolicy: 'never' } }).kind, 'rejected');
});

const pendingReads: readonly [method: string, occurrence: number, reply: CodexJsonValue][] = [
  ['model/list', 1, { data: [model], nextCursor: null }],
  // The credential reader owns the first policy read. Hold the separate controlled admission read.
  ['configRequirements/read', 2, { requirements: null }],
  ['modelProvider/capabilities/read', 1, { webSearch: true, imageGeneration: true }],
  ['experimentalFeature/list', 1, { data: [], nextCursor: null }],
];
for (const [method, occurrence, reply] of pendingReads) {
  test(`canceling discovery during ${method} disposes the exact probe and never starts work`, async (t) => {
    const held = Promise.withResolvers<void>();
    const abort = new AbortController();
    const { discover, peer } = await controls(t, { reads: {
      [method]: ({ count }) => count === occurrence ? { result: reply, after: held.promise } : undefined,
    } });
    try {
      const pending = discover(abort.signal);
      await waitUntil(() => peer.writes(method).length === occurrence, method);
      abort.abort();
      const result = await settleWithin(pending, 'discovery to stop before the held reply');
      assert.equal(result.kind, 'unavailable');
      assert.equal(result.reason.code, 'canceled');
      await waitUntil(() => peer.processes.every((child) => child.closed()), 'canceled probe disposal');
      peer.assertClosed();
      assert.equal(peer.receipts(method).length, occurrence - 1);
      assert.equal(peer.writes('thread/start').length, 0);
      assert.equal(peer.writes('turn/start').length, 0);
    } finally {
      held.resolve();
    }
  });
}

test('a credential policy read cannot replace the fresh managed-policy response', async (t) => {
  const { discover, peer } = await controls(t, { reads: {
    'configRequirements/read': ({ count }) => count === 1 ? { result: { requirements: null } } : absent(),
  } });
  assert.equal((await discover()).kind, 'unavailable');
  assert.equal(peer.writes('configRequirements/read').length, 2);
  assert.equal(peer.writes('thread/start').length, 0);
});

test('a local or provider restriction excludes the route even with a complete model menu', async (t) => {
  const denied: CodexJsonValue[] = [
    { allowLocal: false }, { allowedModelProviders: [] }, { allowedLoginMethods: ['api'] },
  ];
  for (const requirements of denied) {
    const { discover, peer } = await controls(t, { reads: {
      'configRequirements/read': () => ({ result: { requirements } }),
    } });
    assert.equal((await discover()).kind, 'unavailable');
    assert.equal(peer.writes('thread/start').length, 0);
  }
});

test('a masked native identifier cannot become a selectable value', async (t) => {
  const { discover, peer } = await controls(t, { reads: {
    'model/list': () => ({ result: { data: [{ ...model, id: '[REDACTED]' }], nextCursor: null } }),
  } });
  assert.equal((await discover()).kind, 'unavailable');
  assert.equal(peer.writes('thread/start').length, 0);
});

test('a partial feature registry cannot establish even a listed tier', async (t) => {
  const { discover, peer } = await controls(t, { reads: {
    'experimentalFeature/list': ({ count }) => count === 1 ? { result: { data: [
      { name: 'fast_mode', stage: 'stable', enabled: true, defaultEnabled: true },
    ], nextCursor: 'more' } } : absent(),
  } });
  assert.equal((await discover()).kind, 'unavailable');
  assert.equal(peer.writes('experimentalFeature/list').length, 2);
  assert.equal(peer.writes('thread/start').length, 0);
});

const ultra = { ...pair, serviceTier: { kind: 'listed', id: 'ultrafast' } } as const;
const tierModel = {
  ...model, defaultServiceTier: 'ultrafast',
  serviceTiers: ['priority', 'ultrafast', 'flex'].map(id => ({ id, name: id, description: id })),
};

function speedReads(
  capability: () => CodexJsonValue | undefined, features: Record<string, boolean>, featureRequirements: Record<string, boolean>,
) {
  return {
    'model/list': () => ({ result: { data: [tierModel], nextCursor: null } }),
    'experimentalFeature/list': () => ({ result: {
      data: Object.entries(features).map(([name, enabled]) => ({ name, stage: 'stable', enabled, defaultEnabled: true })),
      nextCursor: null,
    } }),
    'configRequirements/read': () => {
      const value = capability();
      return { result: { requirements: { featureRequirements }, ...(value !== undefined && { supportsIndependentSpeedModes: value }) } };
    },
  };
}

const fast = { fast_mode: true };
const speeds = { fast_mode: true, ultrafast_mode: true };
const allTiers = ['priority', 'ultrafast', 'flex', 'default'];
const withoutUltra = ['priority', 'flex', 'default'];
for (const [scenario, capability, registry, policy, expected] of [
  ['omitted with only Fast registered', undefined, fast, {}, allTiers],
  ['omitted with Fast denied', undefined, speeds, { fast_mode: false }, ['flex']],
  ['null with Fast disabled', null, { ...speeds, fast_mode: false }, {}, ['flex']],
  ['false with only Fast registered', false, fast, {}, allTiers],
  ['shared with Ultrafast denied', false, fast, { ultrafast_mode: false }, withoutUltra],
  ['shared with Ultrafast disabled', false, { ...fast, ultrafast_mode: false }, {}, withoutUltra],
  ['independent with Fast denied', true, speeds, { fast_mode: false }, ['ultrafast', 'flex']],
  ['independent with Ultrafast denied', true, speeds, { ultrafast_mode: false }, withoutUltra],
  ['independent with only Fast registered', true, fast, {}, withoutUltra],
] as const) {
  test(`speed mode policy (${scenario}) filters the menu and explicit selection`, async t => {
    const run = await controls(t, { reads: speedReads(() => capability, registry, policy) });
    const input = await run.choose(ultra);
    const row = input.discovery.menu.models[0]!;
    const eligible = expected.some(id => id === 'ultrafast');
    assert.deepEqual(row.serviceTiers, expected);
    assert.equal(row.defaultServiceTier, eligible ? 'ultrafast' : undefined);
    assert.ok(input.discovery.menu.inherit.includes('serviceTier'));
    assert.equal(run.controller.prepare(input).kind, eligible ? 'ready' : 'rejected');
    assert.equal(run.peer.writes('thread/start').length, 0);
  });
}

test('an invalid speed mode capability cannot establish independent policy', async t => {
  const run = await controls(t, { reads: speedReads(() => 'true', speeds, { fast_mode: false }) });
  const result = await run.discover();
  assert.equal(result.kind, 'unavailable');
  assert.equal(result.reason.code, 'incomplete');
});

test('a disabled Fast gate preserves inheritance and excludes the explicit standard reset', async t => {
  const reads = speedReads(() => true, speeds, { fast_mode: false });
  const { controller, choose } = await controls(t, { reads });
  const result = controller.prepare(await choose({ ...pair, serviceTier: { kind: 'standard' } }));
  assert.equal(result.kind, 'rejected');
  assert.equal(result.reason.field, 'serviceTier');
  const run = await controls(t, {
    reads, opening: { serviceTier: null },
    turn: ({ threadId }) => ({ afterReceipt: [settings(threadId, { serviceTier: null })] }),
  });
  const { receipt } = await run.execute(pair);
  assert.equal(receipt.terminal, 'completed');
  assert.equal(receipt.invalidation, undefined);
  assert.equal(run.peer.writes('thread/start')[0]?.params?.serviceTier, undefined);
  assert.equal(run.peer.writes('turn/start')[0]?.params?.serviceTier, undefined);
});

test('independent Ultrafast reaches the opening when Fast is denied', async t => {
  const run = await controls(t, {
    reads: speedReads(() => true, speeds, { fast_mode: false }),
    opening: { serviceTier: 'ultrafast' },
    turn: ({ threadId }) => ({ afterReceipt: [settings(threadId, { serviceTier: 'ultrafast' })] }),
  });
  const { receipt } = await run.execute(ultra, ['serviceTier']);
  assert.equal(run.peer.writes('thread/start')[0]?.params?.serviceTier, 'ultrafast');
  assert.equal(run.peer.writes('turn/start')[0]?.params?.serviceTier, undefined);
  assert.equal(receipt.fields.find(row => row.field === 'serviceTier')?.outcome, 'matched');
});

test('a speed mode capability change invalidates an identical menu before input', async t => {
  let independent = true;
  const run = await controls(t, { reads: speedReads(() => independent, speeds, {}), opening: { serviceTier: 'ultrafast' } });
  const { input, launch } = await run.approve(ultra);
  const session = await run.adapter.createSession(input);
  independent = false;
  await assert.rejects(submit(session));
  await session.close({ reason: 'other' });
  assert.equal(launch.receipt().send, 'refused');
  assert.equal(run.peer.writes('turn/start').length, 0);
});

test('an inherited writable sandbox with no established project trust cannot open a thread', async (t) => {
  const { choose, controller, peer } = await controls(t, { reads: {
    'config/read': () => configuration({ values: { sandbox_mode: 'workspace-write' } }),
  } });
  const input = await choose();
  assert.ok(!input.discovery.menu.inherit.includes('access'));
  assert.ok(!input.discovery.menu.permissionProfiles.includes(':workspace'));
  assert.ok(input.discovery.menu.sandboxModes.includes('workspace-write'));
  assert.equal(controller.prepare(input).kind, 'rejected');
  assert.equal(peer.writes('thread/start').length, 0);
});

// ------------------------------------------------------------------------------------------------
//                Only native aliases with a single verified parent may cross the controlled boundary
// ------------------------------------------------------------------------------------------------

const alias = { kind: 'profile', id: 'qa-audit', extends: ':read-only' } as const;
const aliasSelection = { ...pair, access: alias };

async function namedProfile(t: TestContext, options: {
  key?: boolean; writable?: boolean; trusted?: boolean; denied?: boolean; unlisted?: boolean; noOrigin?: boolean;
  competing?: boolean; requirements?: CodexJsonObject; definition?: CodexJsonObject; opening?: CodexJsonObject;
} = {}) {
  const { key, writable, trusted, denied, unlisted, noOrigin, competing } = options;
  const activePermissionProfile = { id: alias.id, extends: writable ? ':workspace' : ':read-only' };
  const sandbox: CodexJsonObject = writable ? { type: 'workspaceWrite', writableRoots: [], networkAccess: false }
    : { type: 'readOnly', networkAccess: false };
  const state = { revision: 'a' };
  const run = await controls(t, {
    key,
    reads: {
      'config/read': ({ params }) => {
        const profile = { extends: activePermissionProfile.extends, description: 'private-description', ...options.definition };
        const values = {
          ...(trusted && { projects: { [String(params.cwd)]: { trust_level: 'trusted' } } }),
          permissions: { [alias.id]: profile },
        };
        const { result } = configuration({ key, revision: state.revision, values });
        const origin = result.origins.permissions;
        const origins = noOrigin ? {} : Object.fromEntries(Object.keys(profile).map(field =>
          [`permissions.${alias.id}.${field}`, origin]));
        const layers = [...result.layers, ...(competing ? [{
          name: { type: 'system', file: '/system/config.toml' }, version: 'other', config: values,
        }] : [])];
        const effective = { ...result.config, permissions: { [alias.id]: {
          filesystem: null, network: null, workspace_roots: null, credentials: null, ...profile,
        } } };
        return { result: { ...result, config: effective, origins, layers } };
      },
      'configRequirements/read': () => ({ result: { requirements: options.requirements ?? null } }),
      'permissionProfile/list': () => ({ result: {
        data: unlisted ? [] : [{ id: alias.id, allowed: !denied }], nextCursor: null,
      } }),
    },
    opening: { activePermissionProfile, sandbox, ...options.opening },
    turn: ({ threadId }) => ({ afterReceipt: [settings(threadId, { activePermissionProfile, sandboxPolicy: sandbox })] }),
  });
  return { ...run, state };
}

for (const key of [false, true]) {
  for (const writable of [false, true]) {
    test(`named profile retains the native ID and exact parent on ${key ? 'key' : 'ChatGPT'} for writable=${writable}`, async t => {
      const { execute, peer, workingDirectory } = await namedProfile(t, { key, writable, trusted: writable });
      const access = { ...alias, extends: writable ? ':workspace' : ':read-only' } as const;
      const { receipt } = await execute({ ...pair, access }, ['access']);
      for (const request of ['thread/start', 'turn/start']) {
        const params = peer.writes(request)[0]!.params!;
        assert.equal(params.permissions, access.id);
        assert.equal(params.sandbox, undefined);
        assert.equal(params.sandboxPolicy, undefined);
        assert.equal(params.cwd, workingDirectory);
        assert.equal(params.model, pair.model);
      }
      assert.equal(peer.writes('turn/start')[0]!.params!.effort, pair.reasoningEffort);
      assert.equal(receipt.fields.find(field => field.field === 'access')?.outcome, 'matched');
      assert.deepEqual(parseCodexControlReceipt(receipt), receipt);
      assert.throws(() => parseCodexControlReceipt({ ...receipt, schemaRevision: 2 }), TypeError);
      assert.doesNotMatch(JSON.stringify(receipt), /private-description|private-fixture/u);
    });
  }
}

test('unverified, redefined, disallowed or widened profiles never appear in the controlled menu', async t => {
  const cases: Parameters<typeof namedProfile>[1][] = [
    { writable: true }, { noOrigin: true }, { competing: true }, { unlisted: true }, { denied: true },
    { requirements: { allowedPermissionProfiles: { [alias.id]: false } } },
    { requirements: { allowedSandboxModes: ['workspace-write'] } },
    { definition: { extends: ':danger-full-access' } }, { definition: { extends: 'second-alias' } },
    { definition: { network: { enabled: true } } }, { definition: { filesystem: { ':root': 'write' } } },
    { definition: { workspace_roots: ['/extra'] } }, { definition: { unknown: true } },
  ];
  for (const options of cases) {
    const { choose, controller } = await namedProfile(t, options);
    const input = await choose(aliasSelection);
    assert.ok(!input.discovery.menu.permissionProfiles.includes(alias.id));
    assert.equal(controller.prepare(input).kind, 'rejected');
  }
});

test('a named profile requires its exact approved parent and source revision', async t => {
  const { choose, controller } = await namedProfile(t);
  const input = await choose({ ...pair, access: { ...alias, extends: ':workspace' } });
  assert.deepEqual(input.discovery.menu.permissionProfileAliases, [{ id: alias.id, extends: alias.extends }]);
  assert.equal(controller.prepare(input).kind, 'rejected');
  const run = await namedProfile(t);
  const approved = await run.approve(aliasSelection);
  run.state.revision = 'b';
  await assert.rejects(async () => run.adapter.createSession(approved.input));
  assert.equal(run.peer.writes('thread/start').length, 0);
});

test('a substituted name, parent or sandbox blocks the task even on an allowed named profile', async t => {
  const openings: CodexJsonObject[] = [
    { activePermissionProfile: { id: alias.id } }, { activePermissionProfile: { id: ':read-only' } },
    { activePermissionProfile: { id: alias.id, extends: ':workspace' } },
    { sandbox: { type: 'readOnly', networkAccess: true } },
    { sandbox: { type: 'workspaceWrite', networkAccess: false, writableRoots: [] } },
  ];
  for (const opening of openings) {
    const run = await namedProfile(t, { opening });
    const { input } = await run.approve(aliasSelection);
    await assert.rejects(async () => run.adapter.createSession(input));
    assert.equal(run.peer.writes('turn/start').length, 0);
  }
});
