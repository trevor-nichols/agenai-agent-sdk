// ------------------------------------------------------------------------------------------------
//                runSelectionOutcomes.test.ts - Original selection across failure and teardown paths
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';
import { parseCursorRunSelection, type CursorRunSelection } from '@agen-ai/provider-cursor';
import type { RunResult, SDKMessage } from '@cursor/sdk';
import type { CursorRun, CursorSdkModule } from '../src/node/index.js';
import { collect, events, open, sessionInput, turn } from './support.js';

const agentId = 'original-agent', id = 'original-run', requestId = 'original-request';
const model = { id: 'native' };
const reported = { kind: 'reported', source: 'handle_and_result', agentId, runId: id, requestId, model } satisfies CursorRunSelection;

async function setup(t: TestContext, credentialDiscovery: 'declared-only' | 'ambient' = 'declared-only') {
  const calls = { sends: 0, waits: 0, streams: 0, cancels: 0, closes: 0 };
  const streaming = Promise.withResolvers<void>();
  const canceled = Promise.withResolvers<void>();
  const result: RunResult = { id, requestId, model: { ...model }, status: 'finished' };
  const messages: SDKMessage[] = [];
  const hooks: { send?: () => void; drain?: () => Promise<void>; wait?: () => Promise<void>; cancel?: () => void } = {};
  const run: CursorRun = {
    agentId, id, requestId, model: { ...model },
    async *stream() {
      calls.streams++;
      streaming.resolve();
      yield* messages;
      await hooks.drain?.();
    },
    async wait() { calls.waits++; await hooks.wait?.(); return result; },
    async cancel() { calls.cancels++; hooks.cancel?.(); canceled.resolve(); },
    async steer() { return assert.fail('Unexpected steer'); },
  };
  const sdk: CursorSdkModule = {
    version: '1.4.2', Cursor: { models: { async list() { return [{ id: 'auto', displayName: 'Auto' }]; } } },
    Agent: { async create() {
      return { agentId, model, async send() { calls.sends++; hooks.send?.(); return run; },
        close() { calls.closes++; }, async [Symbol.asyncDispose]() { calls.closes++; } };
    } },
  };
  const diagnostics: string[] = [];
  const { instance, registry } = await open({ sdk: async () => sdk, credentialDiscovery,
    onDiagnostic({ reasonCode, fieldPath }) {
      if (reasonCode === 'cursor_native_field_unknown' && fieldPath) diagnostics.push(fieldPath);
    } });
  t.after(async () => {
    canceled.resolve();
    assert.equal(await registry.dispose(), undefined);
    assert.equal(calls.closes, 1);
  });
  const session = await instance.adapter.createSession(sessionInput);
  const interrupt = () => {
    const port = session.interruption;
    assert(port.kind === 'supported');
    return port.interruptTurn({ turnId: turn.turnId, reason: 'user_requested' });
  };
  return { run, result, session, interrupt, hooks, messages, calls, diagnostics, streaming: streaming.promise, canceled: canceled.promise };
}

function verify(outputs: AgentProviderOutput[], outcome: 'completed' | 'failed' | 'canceled', expected: CursorRunSelection) {
  assert.deepEqual(events(outputs).map(event => event.type), ['turn.started', 'usage.observed',
    ...(outcome === 'failed' ? ['runtime.error'] : []), 'turn.completed']);
  const last = outputs.at(-1);
  assert(last?.kind === 'event' && last.event.type === 'turn.completed');
  assert.equal(last.event.payload.outcome, outcome);
  assert.deepEqual(parseCursorRunSelection(last.evidence), expected);
}

for (const failure of ['send', 'wait', 'stream before wait', 'stream after wait'] as const) {
  test(`a failure during ${failure} retains the native outcome and available evidence`, { timeout: 5_000 }, async t => {
    const { session, hooks, calls, canceled } = await setup(t);
    const fail = () => { throw new Error('Native failure'); };
    if (failure === 'send') hooks.send = fail;
    else if (failure === 'wait') hooks.wait = fail;
    else {
      if (failure === 'stream before wait') hooks.wait = () => canceled;
      hooks.drain = async () => { await tick(); fail(); };
    }
    verify(await collect(session.startTurn(turn).outputs), 'failed', failure === 'send' ? { kind: 'unavailable', reason: 'no_run' }
      : failure === 'wait' ? { kind: 'unavailable', reason: 'no_result' } : reported);
    const entered = failure === 'send' ? 0 : 1;
    assert.deepEqual(calls, { sends: 1, streams: entered, waits: entered, cancels: failure === 'stream before wait' ? 1 : 0, closes: 0 });
  });
}

test('interruption before native dispatch emits a cancellation with no run', async t => {
  const { session, interrupt, calls } = await setup(t);
  const outputs = collect(session.startTurn(turn).outputs);
  assert.equal((await interrupt()).status, 'canceled');
  verify(await outputs, 'canceled', { kind: 'unavailable', reason: 'no_run' });
  assert.deepEqual(calls, { sends: 0, streams: 0, waits: 0, cancels: 0, closes: 0 });
});

for (const exit of ['interrupt', 'cancel retry', 'reader departure'] as const) {
  test(`selection through ${exit} while the native run is active`, { timeout: 5_000 }, async t => {
    const { session, interrupt, hooks, streaming, canceled, calls, result } = await setup(t);
    hooks.drain = hooks.wait = () => canceled;
    result.status = 'cancelled';
    const outputs = session.startTurn(turn).outputs;
    if (exit === 'reader departure') {
      const reader = outputs[Symbol.asyncIterator]();
      assert.equal((await reader.next()).done, false);
      await streaming;
      await reader.return!();
      await canceled;
      assert.equal((await reader.next()).done, true);
    } else {
      const pending = collect(outputs);
      await streaming;
      if (exit === 'cancel retry') {
        hooks.cancel = () => { throw new Error('Refused cancel'); };
        assert.equal((await interrupt()).status, 'failed');
        delete hooks.cancel;
      }
      assert.equal((await interrupt()).status, 'canceled');
      verify(await pending, 'canceled', reported);
    }
    await session.close({ reason: 'idle' });
    assert.deepEqual(calls, { sends: 1, streams: 1, waits: 1, cancels: exit === 'cancel retry' ? 2 : 1, closes: 1 });
  });
}

test('the handle can supply a model when wait omitted it', async t => {
  const { session, result } = await setup(t);
  delete result.model;
  verify(await collect(session.startTurn(turn).outputs), 'completed', { ...reported, source: 'handle' });
});

test('copying selection metadata keeps the native outcome on a result with non-enumerable status', async t => {
  const { session, result } = await setup(t);
  Object.defineProperty(result, 'status', { enumerable: false, get: () => 'finished' });
  verify(await collect(session.startTurn(turn).outputs), 'completed', reported);
});

for (const mode of ['ambient', 'declared-only'] as const) {
  for (const [outcome, field] of [
    ['completed', 'error'], ['completed', 'result'], ['completed', 'usage'],
    ['failed', 'result'], ['failed', 'usage'],
  ] as const) {
    test(`${mode} retains the ${outcome} primary terminal when optional ${field} is unreadable`, async t => {
      const { session, result, diagnostics } = await setup(t, mode);
      Object.assign(result, { model: { ...model, futureVariant: 'extended' } });
      if (outcome === 'failed') {
        result.status = 'error';
        result.error = { message: 'Original primary failure' };
      }
      let reads = 0;
      Object.defineProperty(result, field, { enumerable: false, get() {
        reads++;
        throw new Error('Optional accessor failure');
      } });
      const outputs = await collect(session.startTurn(turn).outputs);
      verify(outputs, outcome, { kind: 'unavailable', reason: 'invalid' });
      assert.deepEqual(diagnostics, ['runResult.model.futureVariant']);
      assert(reads <= 1);
      assert(!JSON.stringify(outputs).includes('Optional accessor failure'));
      if (outcome === 'failed') {
        const error = events(outputs).find(event => event.type === 'runtime.error')?.payload.error;
        assert.equal(error?.message, 'Original primary failure');
        const last = outputs.at(-1);
        assert(last?.kind === 'event' && last.event.type === 'turn.completed');
        assert.deepEqual(last.event.payload.error, error);
      }
    });
  }

  for (const source of ['stream', 'runResult'] as const) for (const field of ['params', 'entry', 'inherited'] as const) {
    test(`${mode} diagnoses a nested ${source} extension without accepting accessor data (${field})`, async t => {
      const { session, result, messages, diagnostics } = await setup(t, mode);
      const pair = { id: 'fast', value: 'true', futureVariant: 'private fixture value' };
      let reads = 0;
      class Params extends Array<typeof pair> {
        get 0() { reads++; return pair; }
        get 1() { reads++; return pair; }
      }
      const params = field === 'inherited' ? new Params(1) : [pair];
      const candidate = { ...model, params };
      if (field !== 'inherited') Object.defineProperty(field === 'params' ? candidate : params, field === 'params' ? 'params' : '0', {
        enumerable: true, get() { reads++; return field === 'params' ? params : pair; },
      });
      if (source === 'stream') messages.push({ type: 'system', subtype: 'init', agent_id: agentId, run_id: id, model: candidate });
      else result.model = candidate;
      const outputs = await collect(session.startTurn(turn).outputs);
      verify(outputs, 'completed', { kind: 'unavailable', reason: 'invalid' });
      assert.deepEqual(diagnostics, [`${source}.model.params[].futureVariant`]);
      assert.equal(reads, 1);
      assert(!JSON.stringify(outputs).includes(pair.futureVariant));
    });
  }

  for (const extra of ['none', 'init', 'result'] as const) {
    test(`${mode} reads initialization and result fields once (model extension: ${extra})`, async t => {
      const { session, result, messages, diagnostics } = await setup(t, mode);
      const init = { type: 'system', subtype: 'init', agent_id: agentId, run_id: id, model, futureField: 'unmapped' } as const;
      const reads: string[] = [];
      for (const [source, object, names] of [
        ['init', init, ['type', 'subtype', 'agent_id', 'run_id', 'model']],
        ['result', result, ['id', 'requestId', 'model']],
      ] as const) {
        for (const name of names) {
          const data: unknown = Reflect.get(object, name);
          const key = `${source}.${name}`;
          Object.defineProperty(object, name, { enumerable: true, get() {
            const repeated = reads.includes(key);
            reads.push(key);
            if (repeated) throw new Error('Selection accessor repeated');
            return name === 'model' && source === extra ? { ...model, futureVariant: 'extended' } : data;
          } });
        }
      }
      messages.push(init);
      const outputs = await collect(session.startTurn(turn).outputs);
      verify(outputs, 'completed', extra === 'none' ? reported : { kind: 'unavailable', reason: 'invalid' });
      assert.equal(reads.length, 8);
      assert.deepEqual(diagnostics.sort(), ['stream.futureField', ...(extra === 'none'
        ? [] : [`${extra === 'init' ? 'stream' : 'runResult'}.model.futureVariant`])].sort());
      assert(!JSON.stringify(outputs).includes('Selection accessor repeated'));
    });
  }
}

for (const field of ['handle', 'requestId', 'model', 'nested', 'init', 'agent_id', 'run_id', 'subtype', 'pair'] as const) {
  test(`unreadable ${field} selection data cannot fail a successful turn`, async t => {
    const { session, run, result, messages } = await setup(t);
    const params = [{ id: 'fast', value: 'true' }];
    const init = { type: 'system', subtype: 'init', agent_id: agentId, run_id: id, model: { ...model, params } } satisfies SDKMessage;
    const initialization = ['init', 'agent_id', 'run_id', 'subtype', 'pair'].includes(field);
    if (initialization) messages.push(init);
    const target = field === 'handle' ? run : field === 'nested' ? result.model! : field === 'pair' ? params : initialization ? init : result;
    const name = field === 'pair' ? '0' : field === 'nested' ? 'id' : field === 'handle' || field === 'init' ? 'model' : field;
    let reads = 0;
    Object.defineProperty(target, name, { enumerable: true, get() { reads++; throw new Error('Unsafe selection getter'); } });
    const outputs = await collect(session.startTurn(turn).outputs);
    verify(outputs, 'completed', { kind: 'unavailable', reason: 'invalid' });
    // Shape diagnostics inspect a parameter container once. Scalar accessors are never needed.
    assert.equal(reads, field === 'nested' ? 0 : 1);
    assert(!JSON.stringify(outputs).includes('Unsafe selection getter'));
  });
}
