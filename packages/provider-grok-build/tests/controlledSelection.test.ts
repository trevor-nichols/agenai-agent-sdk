// ------------------------------------------------------------------------------------------------
//                controlledSelection.test.ts - Grok pair qualification over serialized ACP frames
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';

import { ControlError } from '@agen-ai/provider-kit';

import { parseGrokBuildControlReceipt } from '../src/controlReceipt.js';
import { GROK_BUILD_IDLE_NOTIFICATION_LIMIT, GROK_BUILD_TURN_QUEUE_LIMITS } from '../src/node/constants.js';
import { grokBuildSettingReaders } from '../src/node/controls/settings.js';
import { cwd, discover, fast, fixture, modelRows, options, primary, type Claims, type Fault } from './support/grokBuildControlSelection.js';

test('ACP string selectors qualify each sampling model, then restore model before the original effort', async t => {
  const { open, pairs, writes, sessionId } = fixture(t);
  assert.deepEqual(pairs.sessionChoices(), {});
  await open();
  assert.deepEqual(writes[0], { method: '_x.ai/models/list', params: {} });
  assert.deepEqual(writes.filter(entry => entry.method === 'session/set_config_option').map(entry => entry.params), [
    ['model', primary], ['model', fast],
    ['model', primary], ['reasoning_effort', 'effort-low'], ['model', primary], ['reasoning_effort', 'effort-high'],
    ['model', primary], ['reasoning_effort', 'effort-high'],
  ].map(([configId, value]) => ({ sessionId, configId, value })));
  assert.equal(writes.filter(entry => entry.method === '_x.ai/session/info').length, 8);
  assert.deepEqual(writes.slice(1, 5).map(entry => entry.params.value ?? entry.method), [primary, '_x.ai/session/info', fast, '_x.ai/session/info']);
  const menu = pairs.menu();
  assert.ok(Object.isFrozen(menu.models[0]?.efforts));
  assert.equal(menu.models[0]?.contextWindow, 100_000);
  assert.equal(menu.models[0]?.resolvedModelId, 'display-alias');
  assert.deepEqual(menu.models[0]?.inherited, { effort: 'effort-low', samplingModel: 'sample-low' });
  assert.deepEqual(menu.models[1]?.inherited, { samplingModel: 'fast-sample' });
  assert.deepEqual(menu.models[0]?.efforts.map(row => [row.id, row.value, row.samplingModel]), [
    ['effort-low', 'low', 'sample-low'], ['effort-high', 'high', 'sample-high'],
  ]);
  assert.deepEqual(menu.models[0]?.efforts.map(row => [row.isDefault, row.current]), [[true, false], [false, true]]);
});

test('a percentage requires approval and native readback on every qualified effort of that model', async t => {
  const baseline = await discover(t);
  const unapproved = fixture(t, undefined, undefined, { reportedThreshold: () => 65 });
  await unapproved.open();
  assert.deepEqual(unapproved.pairs.menu(), baseline);

  for (const phase of ['opening', 'high effort']) {
    for (const missing of [undefined, null, '65', -1, 1.5, 101]) {
      let withheld = false;
      const probe = fixture(t, undefined, undefined, {
        approvedThreshold: 0,
        // A later successful restoration read cannot repair either missing observation.
        reportedThreshold(model, effort, read) {
          if (phase === 'opening') return read === 0 ? missing : 85;
          if (read === 0 || model !== primary || effort !== 'effort-high' || withheld) return 85;
          withheld = true;
          return missing;
        },
      });
      await probe.open();
      const [incomplete, supported] = probe.pairs.menu().models;
      assert.deepEqual(incomplete, baseline.models[0], phase);
      assert.deepEqual(supported, { ...baseline.models[1], autoCompactThresholdPercent: 0 }, phase);
    }
  }
});

test('a discovery header can disprove a picker percentage but cannot confirm a missing one', async t => {
  for (const reported of [85, 65, 101, null]) {
    const probe = fixture(t, undefined, undefined, {
      approvedThreshold: 65,
      reportedThreshold: model => model === primary ? 85 : 65,
      afterIdle: { context: { autoCompactThresholdPercent: reported } },
    });
    await probe.open();
    const [first, second] = probe.pairs.menu().models;
    assert.equal(first?.autoCompactThresholdPercent, reported === 85 ? 65 : undefined);
    assert.equal(second?.autoCompactThresholdPercent, reported === 65 ? 65 : undefined);
  }
});

test('startup catalogs must be unscoped and agree with each other and the authenticated list', async t => {
  const list = { currentModelId: primary, defaultModelId: primary, availableModels: modelRows };
  const trial = { menu: await discover(t), model: primary, effort: 'effort-high' };
  for (const run of [undefined, trial]) {
    const advertised = { ...list, _meta: { acceptsUnlistedModelIds: true } };
    const matching = fixture(t, run, undefined, { beforeList: advertised, catalog: () => ({ result: advertised }) });
    assert.ok(matching.gate.notification('_x.ai/models/update', { result: advertised }, {}));
    await matching.open();
    if (run) await matching.pairs.verifyIdle();
    else assert.deepEqual(matching.pairs.menu(), trial.menu);

    for (const change of [{ currentModelId: fast }, { availableModels: modelRows.slice(0, 1) }, { defaultModelId: fast },
      { _meta: { acceptsUnlistedModelIds: false } }]) {
      const stale = fixture(t, run, undefined, { beforeList: { ...list, ...change } });
      await assert.rejects(stale.open(), ControlError);
      assert.deepEqual(stale.writes.map(item => item.method), ['_x.ai/models/list']);
    }
    const reverted = fixture(t, run, undefined, { beforeList: list });
    reverted.pairs.update('_x.ai/models/update', { ...list, currentModelId: fast });
    await assert.rejects(reverted.open(), ControlError);
    for (const extra of [{ _meta: { reasoningEffort: 'low' } }, { _meta: { acceptsUnlistedModelIds: 1 } }, { cwd },
      { configOptions: [] }, { hasMore: true }]) {
      const invalid = fixture(t, run);
      invalid.pairs.update('_x.ai/models/update', { result: { ...list, ...extra } });
      await assert.rejects(invalid.open(), ControlError);
      assert.deepEqual(invalid.writes, []);
    }
    const scoped = fixture(t, run);
    scoped.pairs.update('_x.ai/models/update', { result: { ...list, _meta: { sessionId: scoped.sessionId } } });
    await assert.rejects(scoped.open(), ControlError);
    assert.deepEqual(scoped.writes, []);
  }
  const bounded = fixture(t);
  for (let index = 0; index < GROK_BUILD_IDLE_NOTIFICATION_LIMIT; index++) {
    assert.ok(bounded.gate.notification('_x.ai/models/update', list, {}));
  }
  assert.equal(bounded.gate.notification('_x.ai/models/update', list, {}), false);
  await assert.rejects(bounded.open(), ControlError);
  assert.deepEqual(bounded.writes, []);
});

function confirmations(model: string, effort: string) {
  return [
    { sessionUpdate: 'model_changed', model_id: model, ...(model !== fast && { reasoning_effort: effort.slice(7) }) },
    { sessionUpdate: 'config_option_update', configOptions: options(model, effort) },
  ];
}

test('delayed confirmations require a stable second read before each subsequent setter, including restoration', async t => {
  const probe = fixture(t, undefined, undefined, {
    crossing: (index, model, effort) => index % 2 ? confirmations(model, effort) : [],
  });
  await probe.open();
  assert.deepEqual(probe.pairs.menu(), await discover(t));
  const steps = ['session/set_config_option', '_x.ai/session/info', '_x.ai/session/info'];
  assert.deepEqual(probe.writes.slice(1).map(item => item.method), Array(8).fill(steps).flat());
});

test('discovery never retries a write or discards conflicting observations while settling', async t => {
  const incomplete = fixture(t, undefined, 'transient-options');
  await assert.rejects(incomplete.open(), ControlError);
  assert.deepEqual(incomplete.writes.map(item => item.method), ['_x.ai/models/list', 'session/set_config_option']);
  for (const firstRead of [{ model: 'other' }, { resolvedModelId: 'other' }, { turns: 4 }, { turnIndex: 1 }, { reasoningEffort: 'high' }]) {
    const probe = fixture(t, undefined, undefined, {
      firstRead, crossing: (index, model, effort) => index === 1 ? confirmations(model, effort) : [],
    });
    await assert.rejects(probe.open(), ControlError);
    assert.throws(probe.pairs.menu, ControlError);
    assert.equal(probe.writes.filter(item => item.method === 'session/set_config_option').length, 1);
  }
  for (const conflict of [false, true]) {
    const probe = fixture(t, undefined, undefined, {
      crossing: (index, model, effort) => [
        ...(conflict && index === 1 ? confirmations(model, 'effort-high') : []), ...confirmations(model, effort),
      ],
    });
    await assert.rejects(probe.open(), ControlError);
    assert.throws(probe.pairs.menu, ControlError);
    assert.deepEqual(probe.writes.map(item => item.method), [
      '_x.ai/models/list', 'session/set_config_option', '_x.ai/session/info', ...(conflict ? [] : ['_x.ai/session/info']),
    ]);
  }
});

test('even matching confirmations crossing the final Trial read refuse dispatch without a second read', async t => {
  const probe = fixture(t, { menu: await discover(t), model: primary }, undefined, {
    crossing: (_, model, effort) => confirmations(model, effort),
  });
  await probe.open();
  await assert.rejects(probe.pairs.verifyIdle(), ControlError);
  assert.deepEqual(probe.writes.map(item => item.method), ['_x.ai/models/list', '_x.ai/auth/info', '_x.ai/session/info']);
  assert.throws(probe.pairs.check, ControlError);
});

test('one-sided default evidence only permits explicit effort and a null display ID is absent', async t => {
  for (const fault of ['missing-default', 'missing-marker'] as const) {
    const menu = await discover(t, fault);
    assert.equal(menu.models[0]?.inherited, undefined);
    assert.deepEqual(menu.models[0]?.efforts.map(entry => entry.id), ['effort-low', 'effort-high']);
    const { pairs, open } = fixture(t, { menu, model: primary, effort: 'effort-low' }, fault);
    await open();
    await pairs.verifyIdle();
  }
  const menu = await discover(t, 'null-display');
  assert.equal(menu.models[0]?.resolvedModelId, undefined);
  const { pairs, open, observer } = fixture(t, { menu, model: primary }, 'null-display');
  await open();
  await pairs.verifyIdle();
  assert.ok(!observer!.receipt().observations.some(entry => entry.kind === 'reported' && entry.field === 'resolvedModelId'));
});

for (const shape of ['direct', 'envelope', 'result'] as const) {
  test(`incomplete ${shape} model catalog headers stop discovery and Trial opening before selection`, async t => {
    const trial = { menu: await discover(t), model: primary, effort: 'effort-high' };
    for (const session of [undefined, trial]) {
      for (const _meta of [{ partial: true }, { nextCursor: 'more' }, { header: { truncated: true } }]) {
        const probe = fixture(t, session, undefined, { catalog: (_, list) => {
          if (shape === 'direct') return { ...list, _meta };
          return shape === 'envelope' ? { _meta, result: list } : { result: { ...list, _meta } };
        } });
        await assert.rejects(probe.open(), (error: unknown) => error instanceof ControlError
          && error.reason.code === 'incomplete' && error.reason.phase === (session ? 'open' : 'discover'));
        assert.deepEqual(probe.writes.map(write => write.method), ['_x.ai/models/list']);
        if (!session) assert.throws(probe.pairs.menu, ControlError);
      }
    }
  });
}

test('complete model catalog headers leave unrelated option payloads opaque', async t => {
  const probe = fixture(t, undefined, undefined, { catalog: (_, list) => ({
    _meta: { partial: false }, result: { ...list, _meta: { nextCursor: null },
      availableModels: modelRows.map(row => ({ ...row, header: { truncated: true } })) },
  }) });
  await probe.open();
  assert.deepEqual(probe.pairs.menu(), await discover(t));
});

test('session-scoped catalog replies must agree with the opening before any probe or input', async t => {
  const trial = { menu: await discover(t), model: primary, effort: 'effort-high', permissionMode: 'default' } as const;
  for (const detail of [{ turnIndex: 42 }, { turns: 4 }, { cwd: '/foreign' }, { sessionId: randomUUID() },
    { currentModelId: fast }, { reasoningEffort: 'low' }, { permissionMode: 'auto' }]) {
    for (const session of 'permissionMode' in detail ? [trial] : [trial, undefined]) {
      const probe = fixture(t, session, undefined, { catalog: (sessionId, list) => ({
        result: { ...list, _meta: { 'x.ai/sessionDetail': { sessionId, ...detail } } },
      }) });
      await assert.rejects(probe.open(), ControlError, JSON.stringify(detail));
      assert.deepEqual(probe.writes.map(write => write.method), ['_x.ai/models/list']);
      if (!session) assert.throws(probe.pairs.menu, ControlError);
      else if ('reasoningEffort' in detail || 'currentModelId' in detail) {
        const receipt = parseGrokBuildControlReceipt(probe.observer!.receipt());
        assert.ok(receipt.observations.some(fact => fact.kind === 'conflict' && fact.source === '_x.ai/models/list'));
      }
    }
  }
  const envelope = fixture(t, trial, undefined, { catalog: (sessionId, result) => ({ sessionId, runningPromptId: 'busy', result }) });
  await assert.rejects(envelope.open(), ControlError);
  const match = fixture(t, trial, undefined, { catalog: (sessionId, list) => ({ ...list, sessionId, cwd, turns: 3, reasoningEffort: 'high' }) });
  await match.open();
  await match.pairs.verifyIdle();
});

test('a dropped choice is excluded, uncertain restoration or supersession cannot publish discovery', async t => {
  const menu = await discover(t, 'ignore');
  assert.deepEqual(menu.models[0]?.efforts.map(row => row.id), ['effort-high']);
  assert.equal(menu.models[0]?.inherited, undefined);
  assert.ok(menu.exclusions.some(row => row.effort === 'effort-low' && row.reason === 'denied'));
  assert.equal((await discover(t, 'refresh')).models.length, 2);
  for (const fault of ['rollback', 'superseded', 'early-conflict', 'replacement'] as const) {
    const { open, pairs } = fixture(t, undefined, fault);
    await assert.rejects(open(), ControlError);
    assert.throws(pairs.menu, ControlError);
  }
});

test('Trial uses only the approved metadata value and checks configured ID plus independent idle model twice', async t => {
  const menu = await discover(t);
  for (const choice of [{ model: primary, effort: 'effort-high' }, { model: primary }, { model: fast }]) {
    const { pairs, open, writes, observer } = fixture(t, { menu, ...choice });
    assert.deepEqual(pairs.sessionChoices(), { modelId: choice.model, ...(choice.effort && { reasoningEffort: 'high' }) });
    await open();
    await pairs.verifyIdle();
    pairs.check();
    assert.deepEqual(writes.map(item => item.method), ['_x.ai/models/list', '_x.ai/auth/info', '_x.ai/session/info']);
    const receipt = parseGrokBuildControlReceipt(observer!.receipt());
    assert.equal(receipt.observations.filter(item => item.kind === 'reported' && item.field === 'samplingModel').length, 2);
  }
});

test('the same sampling model cannot conceal a conflicting selection in either idle read', async t => {
  const menu = await discover(t, 'shared');
  assert.deepEqual(menu.models[0]?.efforts.map(option => option.samplingModel), ['sample-high', 'sample-high']);
  const trial = { menu, model: primary, effort: 'effort-high' };
  const low = { configOptions: [{ id: 'reasoning_effort', currentValue: 'effort-low' }] };
  for (const [field, claims] of [
    ['effort', { idle: { ...low, reasoningEffort: 'low' } }],
    ['effort', { opening: low }],
    ['effort', { idle: { reasoningEffort: 'low' } }],
    ['effort', { idle: { reasoningEffort: null } }],
    ['effort', { envelope: { _meta: { 'x.ai/sessionDetail': low } }, idle: { reasoningEffort: 'high' } }],
    ['effort', { idle: { header: { reasoningEffort: 'effort-high' } } }],
    ['effort', { opening: { 'x.ai/sessionConfig': { options: [{ category: 'mode', id: 'effort-low', selected: true }] } } }],
    ['model', { opening: { models: { currentModelId: fast } } }],
    ['model', { idle: { _meta: { modelState: { modelId: fast } } } }],
    ['model', { envelope: { configOptions: [{ id: 'model', currentValue: fast }] } }],
  ] as const) {
    const { open, pairs, control, observer, writes } = fixture(t, trial, 'shared', claims);
    await assert.rejects(open().then(() => pairs.verifyIdle()), ControlError);
    assert.throws(pairs.check, ControlError);
    assert.throws(control.check, ControlError);
    assert.equal(control.canClose(), true);
    const receipt = parseGrokBuildControlReceipt(observer!.receipt());
    assert.equal(receipt.invalidation?.field, field);
    assert.equal(receipt.fields.find(option => option.field === field)?.outcome, 'mismatch');
    assert.throws(observer!.dispatch, ControlError);
    assert.equal(writes.some(entry => entry.method === 'session/set_config_option'), false);
  }
});

test('sparse confirmations keep option IDs, native values, sampling and catalog defaults distinct', async t => {
  const menu = await discover(t, 'shared');
  const high = { id: 'reasoning_effort', currentValue: 'effort-high' };
  const { open, pairs, control, observer, sessionId } = fixture(t, { menu, model: primary, effort: 'effort-high' }, 'shared', {
    opening: { models: { currentModelId: primary, availableModels: modelRows }, reasoningEffort: 'high' },
    envelope: { header: { configOptions: [high] }, mode: 'plan' },
    idle: { modelId: primary, _meta: { 'x.ai/sessionDetail': { reasoningEffort: 'high' } }, modes: { currentModeId: 'auto' } },
  });
  await open();
  pairs.update('session/update', { sessionId, update: {
    sessionUpdate: 'session_info_update', configOptions: [high], commands: [{ modelId: fast, reasoningEffort: 'low' }],
  } });
  await pairs.verifyIdle();
  control.check();
  pairs.check();
  const receipt = parseGrokBuildControlReceipt(observer!.receipt());
  assert.equal(receipt.invalidation, undefined);
  assert.equal(receipt.fields.find(entry => entry.field === 'effort')?.outcome, 'matched');
  assert.equal(receipt.observations.filter(entry => entry.kind === 'reported' && entry.field === 'effort').length, 1);
  observer!.dispatch();
});

test('a primary notification cannot override verified effort between the idle read and dispatch', async t => {
  const menu = await discover(t, 'shared');
  const trial = { menu, model: primary, effort: 'effort-high' };
  const wrong = { _meta: { 'x.ai/sessionDetail': { reasoningEffort: 'low' } } };
  for (const frame of [
    { ...wrong, update: { sessionUpdate: 'session_info_update', reasoningEffort: 'high' } },
    { update: { sessionUpdate: 'session_info_update', ...wrong } },
    { ...wrong, update: { sessionUpdate: 'model_changed', model_id: primary, reasoning_effort: 'high' } },
    { update: { sessionUpdate: 'config_option_update', configOptions: options(primary, 'effort-high'), ...wrong } },
  ]) {
    const { open, pairs, control, observer, sessionId } = fixture(t, trial, 'shared');
    await open();
    await pairs.verifyIdle();
    assert.throws(() => pairs.update('session/update', { sessionId, ...frame }), ControlError);
    assert.throws(control.check, ControlError);
    assert.throws(pairs.check, ControlError);
    const receipt = parseGrokBuildControlReceipt(observer!.receipt());
    assert.equal(receipt.invalidation?.field, 'effort');
    assert.equal(receipt.fields.find(option => option.field === 'effort')?.outcome, 'mismatch');
    assert.throws(observer!.dispatch, ControlError);
  }
  const { open, pairs, sessionId, observer } = fixture(t, trial, 'shared');
  await open();
  assert.throws(() => pairs.update('_x.ai/models/update', { sessionId, result: {
    ...wrong, currentModelId: primary, defaultModelId: primary, availableModels: modelRows,
  } }), ControlError);
  await assert.rejects(pairs.verifyIdle(), ControlError);
  assert.equal(parseGrokBuildControlReceipt(observer!.receipt()).invalidation?.field, 'effort');
});

test('contradictory effort prevents discovery and also rejects drift of an inherited option', async t => {
  for (const claims of [{ opening: { reasoningEffort: 'low' } }, { idle: { reasoningEffort: 'high' } }]) {
    const probe = fixture(t, undefined, 'shared', claims);
    await assert.rejects(probe.open(), ControlError);
    assert.throws(probe.pairs.menu, ControlError);
  }
  const menu = await discover(t);
  const trial = fixture(t, { menu, model: primary }, undefined, { idle: { reasoningEffort: 'high' } });
  await trial.open();
  await assert.rejects(trial.pairs.verifyIdle(), ControlError);
  assert.equal(parseGrokBuildControlReceipt(trial.observer!.receipt()).invalidation?.field, 'effort');
});

test('session/new cannot contradict configOptions through a second model or effort claim', async t => {
  const menu = await discover(t);
  const trial = { menu, model: primary, effort: 'effort-high' };
  const configOptions = options(primary, 'effort-high');
  const selected = (category: string, id: string) => ({ category, id, selected: true });
  const legacy = (...entries: ReturnType<typeof selected>[]) => ({ _meta: { 'x.ai/sessionConfig': { options: entries } } });
  for (const extra of [
    { models: { currentModelId: fast } },
    { models: { currentModelId: null } },
    { models: { currentModelId: primary, availableModels: [modelRows[1]] } },
    { _meta: { 'x.ai/sessionDetail': { currentModelId: fast } } },
    { _meta: { modelState: { currentModelId: fast } } },
    { header: { sessionDetail: { configOptions: [{ id: 'reasoning_effort', currentValue: 'effort-low' }] } } },
    { _meta: { modelId: fast } },
    { _meta: { reasoningEffort: 'low' } },
    { _meta: { reasoningEffort: 'effort-high' } },
    legacy(selected('model', fast)),
    legacy(selected('model', primary), selected('model', fast)),
    legacy(selected('mode', 'effort-low')),
  ]) {
    const { pairs, writes } = fixture(t, trial);
    assert.throws(() => pairs.created({ configOptions, ...extra }), ControlError);
    assert.deepEqual(writes, []);
  }
  const { pairs } = fixture(t, trial);
  pairs.created({
    configOptions, models: { currentModelId: primary, availableModels: modelRows },
    _meta: {
      modelId: primary, reasoningEffort: 'high', 'x.ai/sessionDetail': { currentModelId: primary },
      'x.ai/sessionConfig': { options: [selected('model', primary), selected('mode', 'effort-high')] },
    },
  });
});

test('wrong sampling model, dropped option, late drift and a busy session refuse without a corrective setter', async t => {
  const menu = await discover(t);
  for (const fault of ['wrong-sampling', 'missing-effort', 'late-change', 'busy', 'stale-catalog', 'changed-turns', 'lost-turns', 'account'] as const) {
    const { open, pairs, writes } = fixture(t, { menu, model: primary, effort: 'effort-high' }, fault);
    await assert.rejects(open().then(() => pairs.verifyIdle()), ControlError);
    assert.equal(writes.some(entry => entry.method === 'session/set_config_option'), false);
    if (fault === 'account') assert.deepEqual(writes.map(item => item.method), ['_x.ai/models/list', '_x.ai/auth/info']);
  }
});

test('a running prompt or changed turn count in the same read as the final idle reply disqualifies dispatch', async t => {
  const menu = await discover(t);
  for (const afterIdle of [{}, { turns: 3 }, { _meta: { 'x.ai/runningPromptId': null } }]) {
    const idle = fixture(t, { menu, model: primary }, undefined, { afterIdle });
    await idle.open();
    await idle.pairs.verifyIdle();
    idle.control.check();
  }
  for (const afterIdle of [{ _meta: { 'x.ai/runningPromptId': 'already-running' } }, { turns: 4 }]) {
    const { pairs, open, control } = fixture(t, { menu, model: primary }, undefined, { afterIdle });
    await open();
    await assert.rejects(pairs.verifyIdle(), ControlError);
    assert.throws(control.check, ControlError);
    assert.equal(control.canClose(), true);
  }
});

test('even an equal settings refresh supersedes the final idle check', async t => {
  const menu = await discover(t);
  const { pairs, open, sessionId } = fixture(t, { menu, model: primary });
  await open();
  await pairs.verifyIdle();
  pairs.update('session/update', { sessionId, update: { sessionUpdate: 'config_option_update', configOptions: options(primary, 'effort-low') } });
  assert.throws(pairs.check, ControlError);
});

async function dispatched(t: TestContext, fault?: Fault) {
  const trial = fixture(t, { menu: await discover(t, fault), model: primary, effort: 'effort-high' }, fault);
  await trial.open();
  await trial.pairs.verifyIdle();
  trial.observer!.dispatch();
  trial.control.dispatched();
  trial.observer!.bind({ requestId: 'agenai-grok-1' });
  trial.observer!.bind({ turnId: 'agenai-turn-first' });
  return trial;
}

test('background tool ownership fails closed on overflow without evicting earlier conflicts', async t => {
  const { gate, sessionId, observer } = await dispatched(t);
  const tool = (toolCallId: string) => gate.notification('session/update', { sessionId },
    { sessionUpdate: 'tool_call', toolCallId, prompt_id: 'other' });
  for (let i = 0; i < GROK_BUILD_TURN_QUEUE_LIMITS.maximumItems; i++) tool(String(i));
  tool('0');
  const update = (toolCallId: string) => gate.notification('session/update', { sessionId }, { sessionUpdate: 'tool_call_update', toolCallId });
  assert.equal(update('0'), false);
  assert.equal(update('unrelated'), true);
  assert.ok(gate.canAnswer());
  assert.equal(tool('overflow'), false);
  assert.equal(update('overflow'), false);
  assert.ok(gate.notification('_x.ai/session_notification', { sessionId }, { sessionUpdate: 'interaction_resolved', tool_call_id: '0' }));
  assert.equal(gate.canAnswer(), false);
  assert.equal(observer!.receipt().invalidation?.code, 'incomplete');
});

test('a primary session header after dispatch withdraws approval without hiding child or terminal frames', async t => {
  const { control, sessionId, observer, gate } = await dispatched(t, 'shared');
  const notify = (id: string, update: Claims) => gate.notification('session/update', { sessionId: id, update }, update);
  const child = randomUUID();
  const low = { sessionUpdate: 'session_info_update', _meta: { 'x.ai/sessionDetail': { reasoningEffort: 'low' } } };
  assert.ok(notify(sessionId, { sessionUpdate: 'subagent_spawned', child_session_id: child, parent_session_id: sessionId, model_id: fast }));
  assert.ok(notify(child, { ...low, turns: 8 }));
  assert.ok(notify(sessionId, { sessionUpdate: 'tool_call', _meta: { modelId: fast }, rawInput: low }));
  assert.ok(notify(sessionId, { sessionUpdate: 'session_info_update', turns: 4, reasoningEffort: 'high' }));
  assert.equal(gate.canAnswer(), true);
  assert.equal(observer!.receipt().observations.filter(item => item.kind === 'reported' && item.field === 'effort').length, 1);

  assert.ok(notify(sessionId, low));
  assert.equal(gate.canAnswer(), false);
  assert.throws(control.check, ControlError);
  assert.ok(notify(child, low));
  assert.ok(notify(sessionId, { sessionUpdate: 'subagent_progress', child_session_id: child }));
  assert.ok(notify(sessionId, { sessionUpdate: 'turn_completed' }));
  assert.ok(gate.notification('_x.ai/session/prompt_complete', { sessionId }, {}));
  const receipt = parseGrokBuildControlReceipt(observer!.receipt());
  assert.equal(receipt.invalidation?.field, 'effort');
  assert.equal(receipt.fields.find(entry => entry.field === 'effort')?.outcome, 'mismatch');
  assert.equal(receipt.fields.find(entry => entry.field === 'model')?.outcome, 'matched');
});

for (const [field, header] of [
  ['model', { _meta: { currentModelId: fast } }],
  ['effort', { header: { reasoning_effort: 'effort-low' } }],
] as const) {
  test(`a queue header after dispatch invalidates only the conflicting ${field} on replay`, async t => {
    const { gate, sessionId, observer } = await dispatched(t);
    const method = '_x.ai/queue/changed';
    const queue = { sessionId, runningPromptId: observer!.receipt().ids.turnId, entries: [] };
    gate.notification(method, { ...queue, _meta: { currentModelId: primary }, header: { reasoning_effort: 'high' } }, {});
    assert.ok(gate.canAnswer());
    gate.notification(method, { ...queue, ...header }, {});
    assert.equal(gate.canAnswer(), false);
    const serialized = JSON.stringify(observer!.receipt());
    assert.doesNotMatch(serialized, /grok-fast|effort-low/u);
    const receipt = parseGrokBuildControlReceipt(JSON.parse(serialized));
    assert.equal(receipt.fields.find(row => row.field === field)?.outcome, 'mismatch');
    assert.equal(receipt.fields.find(row => row.field === (field === 'model' ? 'effort' : 'model'))?.outcome, 'matched');
    assert.equal(receipt.invalidation?.field, field);
    assert.ok(receipt.observations.some(fact => fact.kind === 'conflict' && fact.field === field && fact.source === method));
  });
}

test('a later effort change invalidates the running Trial without corrupting the original model evidence', async t => {
  const { pairs, sessionId, observer, writes } = await dispatched(t);
  pairs.update('_x.ai/session_notification', { sessionId, update: {
    sessionUpdate: 'model_changed', model_id: primary, reasoning_effort: 'low',
  } });
  const receipt = parseGrokBuildControlReceipt(observer!.receipt());
  assert.equal(receipt.fields.find(row => row.field === 'model')?.outcome, 'matched');
  assert.equal(receipt.fields.find(row => row.field === 'effort')?.outcome, 'mismatch');
  assert.equal(receipt.invalidation?.phase, 'observe');
  assert.deepEqual(writes.map(entry => entry.method), ['_x.ai/models/list', '_x.ai/auth/info', '_x.ai/session/info']);
});

test('reject duplicates, missing defaults, unsafe labels and truncated choices before a lossy projection', () => {
  const read = grokBuildSettingReaders(text => !text.includes('secret'), 'discover');
  const list = (availableModels: unknown[]) => ({ currentModelId: primary, availableModels });
  const first = modelRows[0]!;
  const low = first._meta.reasoningEfforts![0]!;
  assert.throws(() => read.catalog(list([first, first])), ControlError);
  assert.throws(() => read.catalog(list([{ ...first, name: 'secret' }])), ControlError);
  assert.throws(() => read.catalog(list([{ ...first, _meta: { ...first._meta, reasoningEfforts: [{ value: 'low' }] } }])), ControlError);
  for (const claims of [{ nextCursor: 'pending' }, { partial: true }]) {
    assert.throws(() => read.catalog({ ...list(modelRows), ...claims }), ControlError);
  }
  for (const efforts of [[low, low], [low, { ...low, id: 'other' }], [{ ...low, value: 'other' }]]) {
    assert.throws(() => read.catalog(list([{ ...first, _meta: { ...first._meta, reasoningEfforts: efforts } }])), ControlError);
  }
  const config = options(primary, 'effort-low');
  assert.throws(() => read.config([...config, config[0]]), ControlError);
  assert.throws(() => read.config([{ ...config[0], options: Array(101).fill({ value: primary }) }]), ControlError);
});
