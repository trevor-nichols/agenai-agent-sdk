// ------------------------------------------------------------------------------------------------
//                controlReceipt.test.ts - Cursor Local correlation, publication and portable replay
// ------------------------------------------------------------------------------------------------

import './support/isolatedHome.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { ControlError, controlReason, createControlReceipt } from '@agen-ai/provider-kit';

import { CURSOR_DEFAULT_SETTING_SOURCES, parseCursorControlReceipt } from '../src/index.js';
import { cursorControlSchema, matchesCursorModel } from '../src/controlReceipt.js';
import { createCursorControlObservation, observeCursorAgentModel } from '../src/node/controlObservation.js';
import { createCursorCredentialGuard } from '../src/node/credentials.js';
import { createCursorDisplay } from '../src/node/display.js';
import { createCursorRunSelectionCollector } from '../src/node/runSelection.js';
import { projectCursorNativeShape } from '../src/node/nativeShape.js';
import { events, turn } from './support.js';
import { controlPeer, heldRun } from './support/controlPeer.js';
import { assertHistoricalCursorReplay } from './support/historicalControlReceipt.js';
import type { McpAuthDecision } from './support/selectionPlatform.js';

test('the original Cursor receipt replays offline and rejects mixed or malformed records', assertHistoricalCursorReplay);

for (const [identity, invalidation, idOnly = false] of [
  ['matching', undefined], ['omitted', 'ambiguous'], ['foreign', 'mismatch'],
  ['missing run ID', 'ambiguous'], ['missing run ID with different init variant', 'ambiguous', true],
  ['omitted with missing run ID', 'ambiguous'],
  ['foreign then throwing ID', 'incomplete'], ['foreign then malformed model', 'incomplete'],
  ['different variant', 'mismatch'], ['different init variant', 'mismatch'], ['child init variant', undefined],
  ['different variant', 'mismatch', true], ['different init variant', 'mismatch', true],
  ['omitted with different variant', 'ambiguous', true],
  ['omitted with different init variant', 'ambiguous', true], ['omitted with matching init variant', 'ambiguous', true],
  ['omitted with child init variant', 'ambiguous', true], ['omitted with queued init variant', 'ambiguous', true],
  ['omitted with malformed init variant', 'ambiguous', true],
  ['matching init variant', undefined, true], ['child init variant', undefined, true],
  ['malformed then changed init variant', 'incomplete'], ['throwing request ID', 'incomplete'],
] as const) {
  test(`controlled MCP answers honor the captured Run.agentId before settlement (${idOnly ? 'default, ' : ''}${identity})`, async t => {
    const answer = Promise.withResolvers<McpAuthDecision>();
    const approved = { kind: 'approved' } as const;
    const rejected = { kind: 'rejected', reason: 'No sign-in.' } as const;
    const app = await controlPeer(t, {
      direct: true,
      async onMcpAuthRequest({ toolCallId }) {
        if (toolCallId === 'pending') return answer.promise;
        return toolCallId === 'deny' ? rejected : approved;
      },
    });
    const modelId = { id: 'tern-2' };
    const { session, launch, submit } = await app.open(idOnly ? { model: modelId } : undefined);
    const auth = app.creates[0]?.local?.onMcpAuthRequest;
    assert.ok(auth);
    const ask = (toolCallId: string) => auth({ serverName: 'local-fixture', toolCallId });
    const foreign = identity.startsWith('foreign');
    const missingAgentId = identity.startsWith('omitted');
    const missingRunId = identity.includes('missing run ID');
    const changedHandle = identity.endsWith('different variant');
    const fast = identity.endsWith('matching init variant') ? 'false' : 'true';
    const variant = { ...modelId, params: [{ id: 'fast', value: fast }, { id: 'context', value: 'standard' }] };
    const observed = Promise.withResolvers<void>();
    let reads = 0, runReads = 0, requestReads = 0, initReads = 0;
    const decisions: (McpAuthDecision | undefined)[] = [];
    let beforeHandle: (McpAuthDecision | undefined)[] | undefined;
    // The SDK can wait for a callback before returning the handle. Waiting for that same
    // handle to decide a fast answer would deadlock the send. Both replies are immediate.
    app.hooks.beforeSendReply = async () => {
      beforeHandle = await Promise.race([Promise.all([ask('fast'), ask('deny')]), tick(undefined)]);
    };
    app.hooks.run = run => {
      // A request begun during send can still complete after handle validation.
      const pending = ask('pending');
      return {
        get agentId() {
          reads++;
          if (missingAgentId) return undefined;
          return foreign && reads === 1 ? 'foreign-agent' : run.agentId;
        },
        get id() {
          runReads++;
          if (identity === 'foreign then throwing ID') throw new Error('private ID error');
          return missingRunId && runReads === 1 ? undefined : run.id;
        },
        model: identity === 'foreign then malformed model' ? { id: '' } : changedHandle ? variant : idOnly ? modelId : run.model,
        get requestId() {
          requestReads++;
          if (identity === 'throwing request ID') throw new Error('private request ID');
          return run.requestId;
        },
        cancel: () => run.cancel(),
        async *stream() {
          if (missingRunId) decisions.push(await ask('before-init'));
          if (identity.endsWith('init variant')) {
            const init = { type: 'system', subtype: 'init',
              agent_id: identity.endsWith('child init variant') ? 'child' : run.agentId!,
              run_id: identity.endsWith('queued init variant') ? 'queued' : run.id! } as const;
            if (identity === 'malformed then changed init variant') {
              yield { ...init, model: { id: '' } };
              decisions.push(await ask('after-malformed'));
            }
            yield { ...init, get model() {
              initReads++;
              return identity === 'omitted with malformed init variant' ? { id: '' } : variant;
            } };
          }
          observed.resolve();
          yield* run.stream();
        },
        async wait() {
          await observed.promise;
          answer.resolve(approved);
          decisions.push(await pending, await ask('new'), await ask('deny'));
          const during = launch.receipt();
          assert.equal(during.send, 'dispatched');
          assert.equal(during.invalidation, undefined);
          assert.equal(during.ids.runId, undefined);
          const result = await run.wait();
          return idOnly ? { ...result, model: modelId } : result;
        },
      };
    };
    try {
      await submit();
    } finally {
      answer.resolve(rejected);
      await session.close({ reason: 'other' });
      await app.owner.dispose();
    }
    assert.deepEqual(beforeHandle, [undefined, rejected]);
    assert.equal(reads, 1);
    assert.equal(runReads, 1);
    assert.equal(requestReads, identity === 'foreign then throwing ID' ? 0 : 1);
    assert.equal(initReads, identity.endsWith('init variant') ? 1 : 0);
    const blocked = missingRunId || changedHandle || invalidation === 'mismatch' || invalidation === 'incomplete'
      || identity === 'omitted with different init variant' || identity === 'omitted with malformed init variant';
    const extraCheck = missingRunId || identity === 'malformed then changed init variant';
    const positive = blocked ? undefined : approved;
    assert.deepEqual(decisions, [...(extraCheck ? [undefined] : []), positive, positive, rejected]);
    assert.equal(app.calls.wait, 1);
    assert.equal(app.calls.stream, 1);
    const receipt = parseCursorControlReceipt(launch.receipt());
    assert.equal(receipt.terminal, 'completed');
    assert.equal(receipt.cleanup, 'confirmed');
    assert.equal(receipt.invalidation?.code, invalidation);
    if (missingAgentId || missingRunId) {
      assert.deepEqual(receipt.ids, { sessionId: app.evidence.handle?.agentId });
      assert.equal(receipt.observations.some(fact => 'source' in fact && fact.source === 'system/init.model'), false);
    }
    assert.doesNotMatch(JSON.stringify(receipt), /private request ID/u);
    if (idOnly) {
      assert.deepEqual(app.evidence.requested, modelId);
      assert.deepEqual(receipt.fields.find(row => row.field === 'model')?.selected, modelId);
      if (!changedHandle) assert.doesNotMatch(JSON.stringify(receipt), /"params"/u);
    }
    // This fixture actually consumed the reservation. A foreign or missing identity still
    // requires reconciling the creating agent, without canceling the already finished row.
    assert.deepEqual(app.reservationReads, foreign || missingAgentId ? [receipt.ids.sessionId] : []);
    const { items } = await app.store.runs.list();
    assert.deepEqual(items.map(({ status }) => status), ['finished']);
  });
}

for (const identity of ['foreign', 'omitted', 'throwing', 'foreign with paged lookup']) {
  test(`an unverified send reply cannot discharge the created Local reservation (${identity})`, async t => {
    const app = await controlPeer(t, { direct: true });
    const { session, submit, launch } = await app.open();
    const created = launch.receipt().ids.sessionId;
    assert.ok(created);
    const runs = async () => (await app.store.runs.list({ filter: { agentIds: [created] } })).items;
    const [reserved] = await runs();
    assert.ok(reserved);
    assert.equal(reserved.status, 'queued');
    // Return a completed handle without consuming the installed SDK's first run.
    const calls = { agentId: 0, stream: 0, wait: 0, cancel: 0 };
    const id = 'foreign-run', requestId = 'foreign-request';
    app.hooks.sendReply = {
      get agentId() {
        if (++calls.agentId > 1) return created;
        if (identity === 'throwing') throw new Error('private ID error');
        return identity === 'omitted' ? undefined : 'foreign-agent';
      },
      id, requestId,
      async *stream() { calls.stream++; yield* []; },
      async wait() { calls.wait++; return { id, requestId, status: 'finished' }; },
      async cancel() { calls.cancel++; },
    };
    const paged = identity === 'foreign with paged lookup';
    try {
      await submit();
      assert.equal(launch.receipt().terminal, 'completed');
      assert.equal(launch.receipt().invalidation?.code,
        identity === 'omitted' ? 'ambiguous' : identity === 'throwing' ? 'incomplete' : 'mismatch');
      assert.equal((await runs())[0]?.status, 'queued');
      if (paged) {
        app.hooks.reservations = 'paged';
        assert.partialDeepStrictEqual(await session.close({ reason: 'other' }), { kind: 'cleanup_owed' });
        assert.equal(launch.receipt().cleanup, 'owed');
        assert.equal((await runs())[0]?.status, 'queued');
        delete app.hooks.reservations;
      } else assert.equal(await session.close({ reason: 'other' }), undefined);
      assert.equal(await app.owner.dispose(), undefined);
      assert.deepEqual((await runs()).map(({ runId, status }) => [runId, status]), [[reserved.runId, 'cancelled']]);
      assert.deepEqual(app.reservationReads, paged ? [created, created] : [created]);
      assert.deepEqual(calls, { agentId: 1, stream: 1, wait: 1, cancel: 0 });
      assert.equal(app.sends.length, 1);
      assert.equal(app.calls.execute, 0);
      assert.equal(parseCursorControlReceipt(launch.receipt()).cleanup, 'confirmed');
    } finally { await app.cleanUnresolvedFixture(); }
  });
}

for (const [trigger, identity] of [
  ['pending interrupt', 'foreign'], ['pending interrupt', 'omitted'], ['pending interrupt', 'throwing'],
  ['pending interrupt', 'matching'], ['stream failure', 'foreign'], ['close', 'foreign'],
] as const) {
  test(`controlled cancellation needs the creating agent (${trigger}, ${identity})`, async t => {
    const app = await controlPeer(t, { direct: true });
    const { session, submit, launch } = await app.open();
    const created = launch.receipt().ids.sessionId;
    assert.ok(created);
    const matching = identity === 'matching';
    const run = heldRun(app, created, identity, trigger === 'stream failure');
    const output = submit();
    try {
      await run.sent;
      const port = session.interruption;
      assert.equal(port.kind, 'supported');
      const interrupted = trigger === 'pending interrupt'
        ? port.interruptTurn({ turnId: turn.turnId, reason: 'user_requested' }) : undefined;
      run.reply();
      await run.streaming;
      const closing = trigger === 'close' ? session.close({ reason: 'other' }) : undefined;
      await tick();
      if (!matching && interrupted) assert.partialDeepStrictEqual(await Promise.race([interrupted, tick()]),
        { status: 'failed', error: { code: 'cursor_interrupt_unconfirmed' } });
      assert.equal(launch.receipt().terminal, undefined);
      run.settle();
      const published = await output;
      await interrupted;
      assert.equal(await closing, undefined);
      assert.deepEqual(run.calls, { agentId: 1, stream: 1, wait: 1, cancel: matching ? 1 : 0 });
      assert.equal(events(published).filter(event => event.type === 'turn.completed').length, 1);
      if (trigger === 'stream failure') assert.equal(launch.receipt().terminal, 'failed');
      assert.equal(await session.close({ reason: 'other' }), undefined);
      assert.equal(await app.owner.dispose(), undefined);
      assert.deepEqual(app.reservationReads, matching ? [] : [created]);
      await app.assertReleased();
      assert.equal(parseCursorControlReceipt(launch.receipt()).cleanup, 'confirmed');
    } finally {
      run.reply();
      run.settle();
      await app.owner.dispose();
    }
  });
}

test('a lost Local create after the queued run is stored leaves cleanup owed without a handle', async t => {
  const app = await controlPeer(t, { direct: true });
  const { input, launch } = await app.approve();
  const { agents, runs } = app.store;
  const get = agents.get.bind(agents);
  const reads: { agentId: string; runId: string }[] = [];
  agents.get = async query => {
    const saved = await get(query);
    if (!saved?.activeRunId) return saved;
    reads.push({ agentId: saved.agentId, runId: saved.activeRunId });
    throw Object.assign(new Error('private store read failed'), { code: 'ECONNRESET' });
  };
  await assert.rejects(async () => app.adapter.createSession(input));
  assert.equal(reads.length, 1);
  const reservation = reads[0]!;
  assert.equal((await runs.get(reservation))?.status, 'queued');
  for (let i = 0; i < 2; i++) {
    assert.partialDeepStrictEqual(await app.owner.dispose(), { kind: 'cleanup_owed' });
    const receipt = parseCursorControlReceipt(launch.receipt());
    assert.deepEqual(receipt.ids, {});
    assert.equal(receipt.send, 'refused');
    assert.equal(receipt.cleanup, 'owed');
  }
  delete app.resources.owner;
  assert.equal((await get(reservation))?.activeRunId, reservation.runId);
  assert.equal((await runs.get(reservation))?.status, 'queued');
  assert.equal(reads.length, 1);
  assert.equal(app.creates.length, 1);
  assert.equal(app.sends.length, 0);
});

test('a pre-create catalog rejection leaves no Local reservation to clean up', async t => {
  const app = await controlPeer(t, { direct: true });
  const { input, launch } = await app.approve();
  app.hooks.list = () => { throw new Error('private catalog failure'); };
  await assert.rejects(async () => app.adapter.createSession(input));
  assert.equal(app.creates.length, 0);
  assert.equal(app.sends.length, 0);
  assert.equal(await app.owner.dispose(), undefined);
  assert.equal(parseCursorControlReceipt(launch.receipt()).cleanup, 'confirmed');
});

const model = { id: 'tern', params: [{ id: 'fast', value: 'false' }, { id: 'context', value: 'standard' }], maxMode: false };
const proposal = {
  proposalRevision: 'rev', launchId: 'launch', runtime: { version: '1.7.0', route: 'harness_login' }, selection: { model },
};
const agentId = 'local-agent';
const id = 'primary-run';
const requestId = 'request';
const handle = { agentId, id, model };
const result = { id, requestId, model };
const init = { type: 'system', subtype: 'init', agent_id: agentId, run_id: id };
const display = createCursorDisplay(createCursorCredentialGuard({ kind: 'stored_login', inheritedApiKey: undefined }, {}), {});

function create(schema = cursorControlSchema) {
  const observer = createControlReceipt(schema, proposal);
  observer.sent('model', 'AgentOptions.model', model);
  observer.sent('settingSources', 'AgentOptions.local.settingSources', CURSOR_DEFAULT_SETTING_SOURCES);
  observer.bind({ sessionId: agentId });
  return observer;
}

function fixture() {
  const observer = create();
  observer.dispatch([{ field: 'mode', destination: 'agent.send.mode', value: 'agent' }]);
  const collector = createCursorRunSelectionCollector(agentId);
  const observation = createCursorControlObservation(observer, collector.primary, model);
  return {
    observer, collector,
    message(value: unknown) {
      const fields = collector.observeInit(value);
      const projected = projectCursorNativeShape('stream', value, () => {}, fields);
      observation.observeInit(projected);
    },
    finish(guard: (value: string) => boolean = () => true, terminal: 'completed' | 'failed' = 'completed') {
      const report = collector.report(guard);
      observation.publish(report, guard, false);
      observer.settle(terminal);
      observer.cleanup('confirmed');
      const receipt = parseCursorControlReceipt(JSON.parse(JSON.stringify(observer.receipt())));
      assert.deepEqual(receipt, observer.receipt());
      return { receipt, report, reports: receipt.observations.filter(item => item.kind === 'reported') };
    },
  };
}

// Let the shared replay engine derive consistent envelopes for impossible Cursor histories.
const { provider, fields, schemaRevision } = cursorControlSchema;
const envelope = { provider, fields, schemaRevision };
const mode = { field: 'mode', destination: 'agent.send.mode', value: 'agent' } as const;

test('a mode write can only appear immediately before its dispatch in a portable snapshot', () => {
  const observer = create();
  const prepared = observer.receipt();
  assert.deepEqual(parseCursorControlReceipt(prepared), prepared);
  observer.dispatch([mode]);
  assert.deepEqual(parseCursorControlReceipt(observer.receipt()), observer.receipt());

  for (const tail of ['none', 'cleanup', 'refusal', 'interrupted dispatch']) {
    const invalid = create(envelope);
    invalid.sent(mode.field, mode.destination, mode.value);
    if (tail === 'refusal') {
      invalid.refuse(controlReason('denied', 'send'));
      invalid.reported('model', 'agent.model', model);
      invalid.cleanup('confirmed');
    } else if (tail === 'cleanup') invalid.cleanup('confirmed');
    else if (tail === 'interrupted dispatch') {
      invalid.reported('model', 'agent.model', model);
      invalid.dispatch();
    }
    assert.throws(() => parseCursorControlReceipt(invalid.receipt()), TypeError, tail);
  }
});

test('a refusal preserves prior readbacks and cleanup but ends native evidence collection', () => {
  const observer = create();
  observer.reported('model', 'agent.model', model);
  observer.refuse(controlReason('denied', 'send'));
  observer.cleanup('owed');
  observer.cleanup('confirmed');
  assert.deepEqual(parseCursorControlReceipt(observer.receipt()), observer.receipt());
  for (const kind of ['reported', 'conflict']) {
    const invalid = create(envelope);
    invalid.refuse(controlReason('denied', 'send'));
    if (kind === 'reported') invalid.reported('model', 'agent.model', model);
    else invalid.conflict('model', 'agent.model');
    invalid.cleanup('confirmed');
    assert.throws(() => parseCursorControlReceipt(invalid.receipt()), TypeError);
  }
});

test('a bound agent requires the selected creation options even when input is refused', () => {
  for (const omit of ['settingSources', 'tools']) {
    const invalid = createControlReceipt(envelope, { ...proposal, selection: { model, tools: [] } });
    invalid.sent('model', 'AgentOptions.model', model);
    if (omit !== 'settingSources') invalid.sent('settingSources', 'AgentOptions.local.settingSources', CURSOR_DEFAULT_SETTING_SOURCES);
    if (omit !== 'tools') invalid.sent('tools', 'AgentOptions.tools', []);
    invalid.bind({ sessionId: agentId });
    invalid.refuse(controlReason('denied', 'send'));
    assert.throws(() => parseCursorControlReceipt(invalid.receipt()), TypeError);
  }
});

test('ordered writes, unordered readback and explicit false Max stay distinct', () => {
  const reversed = { ...model, params: [...model.params].reverse() };
  assert.ok(matchesCursorModel(model, reversed));
  assert.equal(matchesCursorModel(model, { id: model.id, params: model.params }), false);
  assert.equal(matchesCursorModel({ id: model.id }, { id: model.id, params: [] }), false);
  assert.throws(() => createControlReceipt(cursorControlSchema, proposal).sent('model', 'AgentOptions.model', reversed));
  const observer = create();
  observeCursorAgentModel(observer, reversed, display);
  assert.throws(() => observeCursorAgentModel(observer, { ...model, maxMode: true }, display), ControlError);
  assert.throws(() => observer.dispatch([{ field: 'mode', destination: 'agent.send.mode', value: 'agent' }]));
  assert.equal(parseCursorControlReceipt(observer.receipt()).fields.find(field => field.field === 'model')?.outcome, 'mismatch');
});

test('routing IDs cannot be approved or replayed as selections but remain visible as native conflicts', () => {
  const prepared = createControlReceipt(cursorControlSchema, proposal).receipt();
  for (const id of ['Auto', 'auto-smart', 'default', 'router', 'cursor-default']) {
    const routed = { ...model, id };
    assert.throws(() => createControlReceipt(cursorControlSchema, { ...proposal, selection: { model: routed } }), TypeError);
    const fields = prepared.fields.map(field => field.field === 'model' ? { ...field, selected: routed } : field);
    assert.throws(() => parseCursorControlReceipt({ ...prepared, fields }), TypeError);

    const run = fixture();
    run.collector.observeHandle({ ...handle, model: routed });
    run.collector.observeResult({ ...result, model: routed });
    const { receipt, reports } = run.finish();
    assert.equal(receipt.fields.find(field => field.field === 'model')?.outcome, 'mismatch');
    assert.deepEqual(reports.map(entry => entry.kind === 'reported' && entry.value), [routed, routed]);
  }
});

test('one read per native property, detached handle and wait snapshots even with the same SDK model object', () => {
  const run = fixture();
  const shared = structuredClone(model);
  let reads = 0;
  run.collector.observeHandle({ ...handle, get model() { reads++; return shared; } });
  shared.params[0]!.value = 'true';
  const settled = { ...result, get model() { reads++; return shared; } };
  const fields = run.collector.observeResult(settled);
  projectCursorNativeShape('runResult', settled, () => {}, fields);
  shared.params[0]!.value = 'later';
  const { receipt, report, reports } = run.finish();
  assert.equal(reads, 2);
  assert.deepEqual(report, { kind: 'conflict', reason: 'model' });
  assert.deepEqual(reports.map(event => event.kind === 'reported' && event.source), ['Run.model', 'RunResult.model']);
  assert.equal(receipt.fields.find(field => field.field === 'model')?.outcome, 'mismatch');
  assert.equal(receipt.terminal, 'completed');
  assert.doesNotMatch(JSON.stringify(receipt), /later/u);
});

test('both surfaces must establish a primary run but one model and either request ID suffice', () => {
  for (const source of ['handle', 'result'] as const) {
    const run = fixture();
    run.collector.observeHandle(source === 'handle' ? { ...handle, requestId } : { agentId, id });
    run.collector.observeResult(source === 'result' ? result : { id });
    const { receipt, reports } = run.finish();
    assert.deepEqual(receipt.ids, { sessionId: agentId, runId: id, requestId });
    assert.equal(reports.length, 1);
    assert.equal(receipt.fields.find(field => field.field === 'model')?.outcome, 'matched');
    assert.ok(Object.isFrozen(reports[0]));
  }
  for (const [first, last] of [
    [{ ...handle, agentId: 'child' }, result], [handle, { ...result, id: 'other' }],
    [{ ...handle, requestId: 'foreign' }, result], [{ id }, result], [handle, { id, model }],
  ]) {
    const run = fixture();
    run.collector.observeHandle(first);
    run.collector.observeResult(last);
    const { receipt, reports } = run.finish();
    assert.deepEqual(receipt.ids, { sessionId: agentId });
    assert.ok(receipt.invalidation);
    assert.equal(reports.length, 0);
  }
});

test('only primary init lists contribute bounded inventory and conflicting lists cannot confirm a filter', () => {
  const run = fixture();
  run.collector.observeHandle(handle);
  let reads = 0;
  run.message({ ...init, agent_id: 'child', tools: ['read'] });
  run.message({ ...init, run_id: 'other', tools: ['edit'] });
  run.message(init);
  run.message({ ...init, get tools() { reads++; return []; } });
  run.message({ ...init, tools: ['task', 'private-mcp-name'] });
  run.collector.observeResult(result);
  const { receipt, reports } = run.finish();
  assert.equal(reads, 1);
  assert.deepEqual(reports.flatMap(entry => entry.kind === 'reported' && entry.field === 'toolInventory' ? [entry.value] : []),
    [{ names: [], partial: false }, { names: ['task'], partial: true }]);
  assert.doesNotMatch(JSON.stringify(receipt), /private-mcp-name/u);
  assert.equal(receipt.fields.find(field => field.field === 'toolInventory')?.outcome, 'mismatch');
  assert.equal(receipt.fields.find(field => field.field === 'tools')?.outcome, 'unavailable');
  const observations = receipt.observations.filter(entry => entry.kind !== 'conflict');
  const fields = receipt.fields.map(field => field.field === 'toolInventory'
    ? { ...field, outcome: 'unavailable', reason: 'inherited' } : field);
  assert.throws(() => parseCursorControlReceipt({ ...receipt, fields, observations, revision: observations.length + 1 }));
});

test('consensus between the two SDK surfaces does not erase a contradiction with the proposal or the primary init', () => {
  for (const source of ['proposal', 'init'] as const) {
    const run = fixture();
    const other = { ...model, maxMode: true };
    const agreed = source === 'proposal' ? other : model;
    run.collector.observeHandle({ ...handle, model: agreed });
    run.collector.observeResult({ ...result, model: agreed });
    if (source === 'init') run.message({ ...init, model: other });
    const { receipt, report } = run.finish();
    assert.equal(report.kind, source === 'proposal' ? 'reported' : 'conflict');
    assert.equal(receipt.invalidation?.code, 'mismatch');
    assert.equal(receipt.fields.find(field => field.field === 'model')?.outcome, 'mismatch');
    assert.equal(receipt.terminal, 'completed');
  }
});

test('a late publication guard withholds unsafe primary facts and preserves failures', () => {
  const run = fixture();
  run.collector.observeHandle(handle);
  run.collector.observeResult(result);
  const { receipt, reports } = run.finish(value => value !== id);
  assert.equal(reports.length, 0);
  assert.equal(receipt.invalidation?.code, 'incomplete');
  assert.doesNotMatch(JSON.stringify(receipt), /primary-run/u);
  const failed = fixture();
  failed.collector.observeHandle(handle);
  assert.equal(failed.finish(() => true, 'failed').receipt.terminal, 'failed');
});

test('portable replay rejects fabricated identity, private data and impossible chronology', () => {
  const run = fixture();
  const dispatched = run.observer.receipt();
  run.collector.observeHandle(handle);
  run.collector.observeResult(result);
  const { receipt } = run.finish();
  const observations = receipt.observations.filter(event => event.timing !== 'during_run' || event.kind === 'settle');
  for (const change of [
    { version: 2 }, { provider: 'cursor' }, { ids: { ...receipt.ids, sessionId: 'other' } }, { prompt: 'hidden' },
    { ids: dispatched.ids, fields: dispatched.fields, observations, revision: observations.length + 1 },
    { observations: receipt.observations.map(event => event.kind === 'reported' ? { ...event, source: 'agent.model' } : event) },
    { observations: receipt.observations.map(event => event.kind === 'reported' ? { ...event, source: 'Run.model' } : event) },
  ]) assert.throws(() => parseCursorControlReceipt({ ...receipt, ...change }), TypeError);
});
