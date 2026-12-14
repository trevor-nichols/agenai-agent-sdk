// ------------------------------------------------------------------------------------------------
//                selectionProbe.test.ts - Offline controls for the original-run qualification observer
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import type { CursorRunSelection } from '@agen-ai/provider-cursor';
import type { CursorAgent, CursorRun, CursorSdkModule } from '@agen-ai/provider-cursor/node';
import type { ModelSelection, RunResult } from '@cursor/sdk';
import { selectionProbe } from './support/selectionProbe.js';

const requested = { id: 'tern', params: [{ id: 'fast', value: 'false' }] };
const report = {
  kind: 'reported', source: 'handle_and_result', agentId: 'owner', runId: 'original', requestId: 'request', model: requested,
} satisfies CursorRunSelection;
const unchanged = { derivedMaxMode: false, resolvedAlias: false, additionalParams: 0 };
const denied = /Cursor selection proof failed/;
const once = { creates: 1, sends: 1, streams: 1, waits: 1 };

function fixture(maximum: 1 | 2 = 1) {
  const calls = { creates: 0, sends: 0, streams: 0, waits: 0 };
  const result: RunResult = { id: report.runId, requestId: report.requestId, model: structuredClone(requested), status: 'finished' };
  const settlement = Promise.withResolvers<RunResult>();
  const stream = (async function* () {})();
  const run: CursorRun = {
    agentId: report.agentId, id: result.id, requestId: result.requestId, model: result.model,
    supports() { assert.ok(this === run); return true; },
    stream() { assert.ok(this === run); calls.streams++; return stream; },
    wait() { assert.ok(this === run); calls.waits++; return settlement.promise; },
    async cancel() { assert.ok(this === run); },
  };
  const agent: CursorAgent = {
    agentId: report.agentId,
    get model(): never { throw new Error('Unexpected agent model read.'); },
    async send() { assert.ok(this === agent); calls.sends++; return run; },
    close() { assert.ok(this === agent); },
    async [Symbol.asyncDispose]() { assert.ok(this === agent); },
  };
  const native: CursorSdkModule = {
    version: 'synthetic',
    Agent: { async create() { assert.ok(this === native.Agent); calls.creates++; return agent; } },
    Cursor: { models: { async list() { assert.ok(this === native.Cursor.models); return []; } } },
  };
  const probe = selectionProbe(native, maximum);
  async function dispatch(model: ModelSelection = requested) {
    probe.begin(model);
    const owner = await probe.sdk.Agent.create({ model });
    return owner.send('');
  }
  async function complete(model?: ModelSelection) {
    const handle = await dispatch(model);
    const pending = handle.wait();
    handle.stream();
    settlement.resolve(result);
    await pending;
  }
  return { probe, calls, native, agent, run, result, settlement, stream, dispatch, complete };
}

test('discovery is passive and forwarding preserves native receivers, arguments, stream and wait identity', async () => {
  const { probe, calls, native, agent, run, result, settlement, stream } = fixture();
  const options = { model: structuredClone(requested) };
  const sendOptions = { mode: 'plan' as const };
  const create = native.Agent.create;
  Object.defineProperty(native.Agent, 'create', { value(this: typeof native.Agent, input: unknown) {
    assert.ok(input === options);
    return create.call(this, options);
  } });
  const send = agent.send;
  Object.defineProperty(agent, 'send', { value(this: CursorAgent, message: string, input: unknown) {
    assert.ok(message === '' && input === sendOptions);
    return send.call(this, message, sendOptions);
  } });
  Object.defineProperty(result, 'usage', { enumerable: true, get() { throw new Error('Unexpected result read.'); } });
  Object.freeze(run);
  Object.freeze(agent);
  const sdk = { ...probe.sdk };
  assert.ok(sdk.version === native.version);
  await sdk.Cursor.models.list({});
  assert.deepEqual(probe.counts, { creates: 0, sends: 0, streams: 0, waits: 0 });
  probe.begin(requested);
  const owner = await sdk.Agent.create(options);
  const handle = await owner.send('', sendOptions);
  assert.ok(handle.supports?.('stream'));
  const pending = handle.wait();
  assert.ok(pending === settlement.promise && handle.stream() === stream);
  assert.throws(() => probe.verify(report.agentId, report), denied);
  settlement.resolve(result);
  assert.ok(await pending === result);
  result.model!.params![0]!.value = 'true';
  result.id = 'changed';
  assert.deepEqual(probe.verify(report.agentId, report), unchanged);
  assert.throws(() => probe.begin(requested), denied);
  await handle.cancel();
  owner.close();
  await owner[Symbol.asyncDispose]();
  assert.deepEqual(probe.counts, once);
  assert.deepEqual(calls, once);
});

test('explicit arming binds one creation and send, including concurrent attempts and stale owners', async () => {
  const { probe, calls, settlement, result } = fixture(2);
  const create = () => probe.sdk.Agent.create({ model: requested });
  await assert.rejects(create, denied);
  let previous: CursorAgent | undefined;
  for (let index = 0; index < 2; index++) {
    probe.begin(requested);
    assert.throws(() => probe.begin(requested), denied);
    const first = create();
    await assert.rejects(create, denied);
    const owner = await first;
    if (previous) await assert.rejects(previous.send(''), denied);
    const sent = owner.send('');
    await assert.rejects(owner.send(''), denied);
    const run = await sent;
    run.stream();
    const wait = run.wait();
    settlement.resolve(result);
    await wait;
    assert.deepEqual(probe.verify(report.agentId, report), unchanged);
    previous = owner;
  }
  assert.throws(() => probe.begin(requested), denied);
  await assert.rejects(probe.sdk.Agent.create({ model: requested }), denied);
  assert.deepEqual(calls, { creates: 2, sends: 2, streams: 2, waits: 2 });
});

test('wrong outgoing selections never reach native creation, even if the original request changes', async () => {
  const extra = { id: 'context', value: 'long' };
  for (const model of [undefined, { id: 'other' }, { id: requested.id }, { ...requested, maxMode: true },
    { ...requested, params: [{ id: 'fast', value: 'true' }] }, { ...requested, params: [...requested.params, extra] },
    { ...requested, params: [...requested.params, ...requested.params] }]) {
    const { probe, calls } = fixture();
    probe.begin(requested);
    await assert.rejects(probe.sdk.Agent.create({ model }), denied);
    assert.equal(calls.creates, 0);
    assert.equal(probe.counts.creates, 0);
  }
  const { probe, calls } = fixture();
  const mutable = structuredClone(requested);
  probe.begin(mutable);
  mutable.params[0]!.value = 'true';
  await assert.rejects(probe.sdk.Agent.create({ model: mutable }), denied);
  assert.equal(calls.creates, 0);
});

test('even a matching send override consumes the arm without dispatching', async () => {
  const { probe, calls } = fixture();
  probe.begin(requested);
  const owner = await probe.sdk.Agent.create({ model: requested });
  await assert.rejects(owner.send('', { model: requested }), denied);
  await assert.rejects(owner.send(''), denied);
  assert.equal(calls.sends, 0);
  assert.equal(probe.counts.sends, 0);
});

test('native send and wait failures propagate unchanged and cannot trigger retries', async () => {
  for (const phase of ['send', 'wait']) {
    const { probe, agent, settlement } = fixture();
    const failure = new Error();
    if (phase === 'send') Object.defineProperty(agent, 'send', { value: async () => { throw failure; } });
    probe.begin(requested);
    const owner = await probe.sdk.Agent.create({ model: requested });
    const attempt = owner.send('').then(handle => {
      handle.stream();
      const pending = handle.wait();
      settlement.reject(failure);
      return pending;
    });
    await assert.rejects(attempt, (error: unknown) => error === failure);
    await assert.rejects(owner.send(''), denied);
    assert.throws(() => probe.begin(requested), denied);
    assert.throws(() => probe.verify(report.agentId, report), denied);
    assert.equal(probe.counts.sends, 1);
  }
});

test('both native observations must independently match the bound, decoded terminal', async () => {
  for (const surface of ['handle', 'result']) {
    for (const change of [{ id: undefined }, { requestId: undefined }, { model: undefined }, { id: 'other' }, { requestId: 'other' },
      { model: { ...requested, maxMode: false } }, { model: { id: 'other' } }]) {
      const { probe, run, result, complete } = fixture();
      Object.assign(surface === 'handle' ? run : result, change);
      await complete();
      assert.throws(() => probe.verify(report.agentId, report), denied);
    }
  }
  const { probe, complete } = fixture();
  await complete();
  assert.throws(() => probe.verify('other', report), denied);
  const invalid: CursorRunSelection[] = [
    { kind: 'unavailable', reason: 'invalid' }, { kind: 'conflict', reason: 'model' },
    { ...report, source: 'handle' }, { ...report, source: 'result' }, { ...report, agentId: 'other' },
    { ...report, requestId: 'other' }, { ...report, runId: 'other' }, { ...report, model: { ...requested, maxMode: true } },
  ];
  for (const selection of invalid) assert.throws(() => probe.verify(report.agentId, selection), denied);
});

test('missing handle ownership or unreadable metadata fails only at verification', async () => {
  for (const field of ['agentId', 'model', 'requestId']) {
    const { probe, run, result, complete } = fixture();
    if (field === 'agentId') Object.assign(run, { agentId: undefined });
    else Object.defineProperty(field === 'model' ? run : result, field, { get() { throw new Error(); } });
    await complete();
    assert.throws(() => probe.verify(report.agentId, report), denied);
  }
});

test('the observer counts duplicate stream or wait calls without manufacturing a qualifying case', async () => {
  for (const method of ['stream', 'wait'] as const) {
    const { probe, calls, dispatch, result, settlement } = fixture();
    const handle = await dispatch();
    handle.stream();
    const pending = handle.wait();
    handle[method]();
    settlement.resolve(result);
    await pending;
    assert.throws(() => probe.verify(report.agentId, report), denied);
    assert.deepEqual(probe.counts, calls);
  }
});

test('a shared native model cannot rewrite the original handle at wait settlement', async () => {
  const { probe, result, settlement, dispatch } = fixture();
  const handle = await dispatch();
  handle.stream();
  const pending = handle.wait();
  result.model!.maxMode = true;
  settlement.resolve(result);
  await pending;
  assert.throws(() => probe.verify(report.agentId, { ...report, model: result.model! }), denied);
});

test('native agreement cannot replace omitted or changed requested parameters', async () => {
  for (const model of [{ id: requested.id }, { ...requested, params: [{ id: 'fast', value: 'true' }] }]) {
    const { probe, run, result, complete } = fixture();
    Object.assign(run, { model });
    result.model = model;
    await complete();
    assert.throws(() => probe.verify(report.agentId, { ...report, model }), denied);
  }
});

test('additional pairs, derived max mode and a changed ID are distinct observations', async () => {
  for (const change of [{ maxMode: true }, { id: 'canonical' }, {}]) {
    const { probe, run, result, complete } = fixture();
    const model = { ...requested, ...change, params: [...requested.params, { id: 'context', value: 'long' }] };
    Object.assign(run, { model });
    result.model = { ...model, params: model.params.toReversed() };
    await complete();
    assert.deepEqual(probe.verify(report.agentId, { ...report, model }), {
      derivedMaxMode: 'maxMode' in change, resolvedAlias: 'id' in change, additionalParams: 1,
    });
  }
});

test('a parameterless alias can change ID but resetting the public counts cannot renew its budget', async () => {
  const { probe, run, result, complete } = fixture();
  const model = { id: 'canonical' };
  Object.assign(run, { model });
  result.model = model;
  await complete({ id: 'auto' });
  assert.deepEqual(probe.verify(report.agentId, { ...report, model }), { ...unchanged, resolvedAlias: true });
  probe.counts.sends = 0;
  assert.throws(() => probe.begin(requested), denied);
});
