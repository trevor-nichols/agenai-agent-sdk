// ------------------------------------------------------------------------------------------------
//                controlledTurnOutcome.test.ts - Cursor Local ownership at dispatch and settlement
// ------------------------------------------------------------------------------------------------

import './support/isolatedHome.mjs';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import type { AgentStructuredOutputRequest } from '@agen-ai/agent-protocol';
import { ControlError, createControlReceipt } from '@agen-ai/provider-kit';
import { cursorControlSchema, parseCursorControlReceipt } from '../src/controlReceipt.js';
import { CURSOR_DEFAULT_SETTING_SOURCES } from '../src/index.js';
import { createCursorCollaboration } from '../src/node/collaboration.js';
import { createCursorCredentialGuard } from '../src/node/credentials.js';
import { createCursorDisplay } from '../src/node/display.js';
import { createCursorIngress } from '../src/node/ingress.js';
import { ownCursorInitialRun } from '../src/node/initialRun.js';
import { createCursorNative } from '../src/node/native.js';
import type { CursorAgent, CursorRun } from '../src/node/options.js';
import { startCursorRun } from '../src/node/turn.js';
import { isCursorAbort } from '../src/node/turnOutcome.js';
import { collect, events, fakeKey, sessionInput, turn } from './support.js';
import { cursorSdkCallCensus } from './support/sdkCallCensus.js';

const model = { id: 'tern', params: [{ id: 'fast', value: 'false' }], maxMode: false };
const agentId = 'local-agent';
const id = 'primary-run';
const requestId = 'request';
const handle = { id, requestId, model, agentId };
const result = { id, requestId, model, status: 'finished' } as const;
const abort = Object.assign(new Error(fakeKey), { code: 'ABORT_ERR' });
const incomplete = { kind: 'unavailable', reason: 'incomplete' };

function environment(t: TestContext) {
  const guard = createCursorCredentialGuard({ kind: 'api_key_option', apiKey: fakeKey, inheritedApiKey: undefined }, {});
  const display = createCursorDisplay(guard, {});
  const native = createCursorNative({}, display);
  const collaboration = createCursorCollaboration(display);
  const ingress = createCursorIngress();
  t.after(async () => {
    await ingress.close();
    collaboration.close();
    native.release();
    guard.release();
  });
  return { native, display, collaboration, ingress };
}

type Send = (signal: AbortSignal, delta: (value: unknown) => void | Promise<void>) => Promise<CursorRun>;

function launch(t: TestContext, send: Send, schema: AgentStructuredOutputRequest['schema'] = {
  type: 'object', properties: { title: { type: 'string' } }, required: ['title'], additionalProperties: false,
}, duringReservation?: () => void) {
  const port = environment(t);
  let sending: AbortSignal | undefined;
  const observer = createControlReceipt({
    ...cursorControlSchema,
    validate(receipt) {
      // Exercise the same busy observer as the final synchronous consent check.
      if (receipt.observations.at(-1)?.kind === 'dispatch') {
        duringReservation?.();
        if (sending?.aborted) throw new ControlError('canceled', 'send');
      }
      return cursorControlSchema.validate!(receipt);
    },
  }, {
    proposalRevision: 'rev', launchId: 'launch', runtime: { version: '1.7.0', route: 'api_key' },
    selection: { model, structuredOutput: true, abortOnCancel: true },
  });
  observer.sent('model', 'AgentOptions.model', model);
  observer.sent('settingSources', 'AgentOptions.local.settingSources', CURSOR_DEFAULT_SETTING_SOURCES);
  observer.bind({ sessionId: agentId });
  const calls = { send: 0, confirm: 0 };
  const execution = startCursorRun({
    ...port, sessionId: sessionInput.sessionId, turnId: turn.turnId, cwd: sessionInput.workingDirectory,
    manual: false, expectedAgentId: agentId,
    control: { observer, variant: model, abortOnCancel: true, runChecked() {}, closeMcpApprovals() {},
      confirmInitialRun() { calls.confirm++; } },
    output: { kind: 'json_schema', schema },
    start(delta, signal, _connection, write) {
      sending = signal;
      observer.dispatch([
        { field: 'mode', destination: 'agent.send.mode', value: 'agent' },
        { field: 'structuredOutput', destination: 'agent.send.outputSchema', value: true },
        { field: 'abortOnCancel', destination: 'agent.send.signal', value: true },
      ]);
      calls.send++;
      return port.native.dispatch('send prompt', 'agent.send', () => send(signal, delta), write, { isCancellation: isCursorAbort });
    },
  });
  const reading = collect(execution.outputs);
  async function finish() {
    const outputs = await reading;
    const terminal = outputs.at(-1);
    assert(terminal?.kind === 'event' && terminal.event.type === 'turn.completed');
    assert.equal(events(outputs).filter(event => event.type === 'turn.completed').length, 1);
    assert.equal(terminal.event.payload.outcome, await execution.done);
    const receipt = parseCursorControlReceipt(observer.receipt());
    assert.doesNotMatch(JSON.stringify([outputs, receipt]), /private|CURSOR_FIXTURE_KEY/u);
    return { outputs, receipt, ...terminal.event.payload };
  }
  return { execution, calls, finish };
}

test('a Cursor interrupt before handoff refuses input and never calls send', async t => {
  const { execution, calls, finish } = launch(t, async () => { throw new Error(); });
  assert.deepEqual(await execution.interrupt(), { status: 'canceled' });
  const { receipt, structuredOutput, outcome } = await finish();
  assert.deepEqual([calls.send, receipt.send, receipt.refusal?.code, outcome], [0, 'refused', 'canceled', 'canceled']);
  assert.deepEqual(structuredOutput, incomplete);
});

test('a Cursor interrupt inside the final reservation stops dispatch before recording one refusal', async t => {
  const interrupted = Promise.withResolvers<{ status: string }>();
  const { execution, calls, finish } = launch(t, async () => { throw new Error(); }, undefined,
    () => interrupted.resolve(execution.interrupt()));
  assert.deepEqual(await interrupted.promise, { status: 'canceled' });
  const { receipt, outcome, structuredOutput } = await finish();
  assert.deepEqual([calls.send, receipt.send, receipt.refusal?.code, outcome], [0, 'refused', 'canceled', 'canceled']);
  assert.deepEqual(receipt.observations.map(fact => fact.kind), ['sent', 'sent', 'bind', 'refuse']);
  assert.deepEqual(structuredOutput, incomplete);
});

test('an aborted Cursor send before a Run is known preserves uncertain delivery', async t => {
  const started = Promise.withResolvers<void>();
  const { execution, calls, finish } = launch(t, signal => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(abort), { once: true });
    started.resolve();
  }));
  await started.promise;
  assert.deepEqual(await execution.interrupt(), { status: 'canceled' });
  const { receipt, structuredOutput, outcome } = await finish();
  assert.deepEqual([calls, receipt.send, receipt.canceled, outcome], [{ send: 1, confirm: 0 }, 'uncertain', true, 'canceled']);
  assert.deepEqual(receipt.ids, { sessionId: agentId });
  assert.deepEqual(structuredOutput, incomplete);
});

for (const own of [true, false]) {
  test('joined Cursor interrupts and close use only the bound signal with a ' + (own ? 'verified' : 'foreign') + ' handle', async t => {
    const started = Promise.withResolvers<void>();
    const stopped = Promise.withResolvers<void>();
    const reads = { aborted: 0, usage: 0, cancel: 0, stream: 0, wait: 0 };
    const { execution, calls, finish } = launch(t, async (signal, delta) => {
      signal.addEventListener('abort', () => { reads.aborted++; stopped.resolve(); });
      await delta({ update: { type: 'text-delta', text: 'Partial answer' } });
      return {
        ...handle, agentId: own ? agentId : 'foreign',
        get usage() {
          reads.usage++;
          return { inputTokens: 2, outputTokens: 8, totalTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 };
        },
        async *stream() { reads.stream++; started.resolve(); await stopped.promise; throw abort; },
        async wait() { reads.wait++; await stopped.promise; throw abort; },
        async cancel() { reads.cancel++; },
      };
    });
    await started.promise;
    const interrupts = [execution.interrupt(), execution.interrupt()];
    execution.requestClose();
    for (const promise of interrupts) assert.equal((await promise).status, own ? 'canceled' : 'failed');
    const { outputs, receipt, outcome, structuredOutput } = await finish();
    assert.deepEqual([calls.send, calls.confirm, receipt.send, receipt.canceled, outcome], [1, +own, 'dispatched', true, 'canceled']);
    assert.deepEqual(reads, { aborted: 1, usage: +own, cancel: 0, stream: 1, wait: 1 });
    assert.deepEqual(structuredOutput, incomplete);
    assert.match(JSON.stringify(outputs), /Partial answer/u);
    const usage = events(outputs).find(event => event.type === 'usage.observed')?.payload.measurement;
    assert.deepEqual(usage?.kind === 'delta' ? usage.counters.outputTokens : usage?.kind,
      own ? { kind: 'at_least', value: 8, reasons: ['coverage_unknown'] } : 'unavailable');
  });
}

test('a Cursor ABORT_ERR without a local abort is a provider failure', async t => {
  const { finish } = launch(t, async () => { throw abort; });
  const { outcome, structuredOutput } = await finish();
  assert.equal(outcome, 'failed');
  assert.deepEqual(structuredOutput, { kind: 'unavailable', reason: 'provider_error' });
});

test('a definitive Cursor run limit survives a crossing stream abort', async t => {
  const started = Promise.withResolvers<void>();
  const { execution, finish } = launch(t, async signal => ({
    ...handle, async cancel() {},
    async *stream() {
      started.resolve();
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
      throw abort;
    },
    async wait() {
      return { ...result, status: 'error', error: { code: 'run_limit_reached', message: 'private detail' },
        structuredOutput: { title: 'private value' },
        usage: { inputTokens: 3, outputTokens: 8, totalTokens: 11, cacheReadTokens: 0, cacheWriteTokens: 0 } };
    },
  }));
  await started.promise;
  assert.equal((await execution.interrupt()).status, 'failed');
  const { outcome, error, structuredOutput, outputs } = await finish();
  assert.deepEqual([outcome, error?.code], ['failed', 'run_limit_reached']);
  assert.deepEqual(structuredOutput, incomplete);
  const usage = events(outputs).find(event => event.type === 'usage.observed')?.payload.measurement;
  assert(usage?.kind === 'delta');
  assert.deepEqual(usage.counters.outputTokens, { kind: 'at_least', value: 8, reasons: ['coverage_unknown'] });
});

test('Cursor withholds a protected value split across structured string entries', async t => {
  const { finish } = launch(t, async () => ({
    ...handle, async *stream() {}, async cancel() {},
    async wait() { return { ...result, structuredOutput: { parts: [...fakeKey] } }; },
  }), {
    type: 'object', properties: { parts: { type: 'array', items: { type: 'string' } } },
    required: ['parts'], additionalProperties: false,
  });
  const { outcome, structuredOutput } = await finish();
  assert.equal(outcome, 'completed');
  assert.deepEqual(structuredOutput, { kind: 'unavailable', reason: 'provider_error' });
});

test('Cursor detaches only the primary wait value before the stream finishes', async t => {
  const value = { title: 'original' };
  const { finish } = launch(t, async () => ({
    ...handle, structuredOutput: { title: 'private handle' },
    async *stream() { await setImmediate(); value.title = 'private changed'; },
    async wait() { return { ...result, structuredOutput: value }; },
    async cancel() {},
  }));
  const { outcome, structuredOutput } = await finish();
  assert.equal(value.title, 'private changed');
  assert.equal(outcome, 'completed');
  assert.deepEqual(structuredOutput, { kind: 'json', value: { title: 'original' } });
});

test('Cursor never invokes a structured result accessor or publishes a conflicting result', async t => {
  let reads = 0;
  for (const conflict of [false, true]) {
    const { finish } = launch(t, async () => ({
      ...handle, async *stream() {}, async cancel() {},
      async wait() {
        return conflict ? { ...result, id: 'other', structuredOutput: { title: 'private result' } }
          : { ...result, get structuredOutput() { reads++; return { title: 'private accessor' }; } };
      },
    }));
    const { outcome, structuredOutput } = await finish();
    assert.equal(reads, 0);
    assert.equal(outcome, 'completed');
    assert.deepEqual(structuredOutput, { kind: 'unavailable', reason: conflict ? 'provider_error' : 'invalid_json' });
  }
});

for (const delivery of ['rejected', 'unverified'] as const) {
  test('Cursor initial reservation cleanup never races SDK cancel after ' + delivery + ' delivery', async t => {
    const { native } = environment(t);
    const agent: CursorAgent = { agentId, model, async send() { throw new Error(); }, close() {}, async [Symbol.asyncDispose]() {} };
    let status: 'running' | 'cancelled' = 'running';
    let reads = 0;
    let cancels = 0;
    const sdk = cursorSdkCallCensus({
      Agent: {
        async create() { return agent; },
        async listRuns() {
          reads++;
          if (reads === 1) return { items: [] };
          return { items: [{
            ...handle, status, async *stream() {}, async wait() { return result; }, async cancel() { cancels++; },
            supports: () => false, unsupportedReason: () => undefined, conversation: async () => [], onDidChangeStatus: () => () => {},
            async steer() { return 'revert_to_followup'; },
          }] };
        },
      },
      Cursor: { models: { async list() { return []; } } },
    });
    const reservation = ownCursorInitialRun({ agent, createdAgentId: agentId, sdk, native, cwd: sessionInput.workingDirectory });
    const controller = new AbortController();
    const pending = Promise.withResolvers<CursorRun>();
    const send = reservation.claim(() => pending.promise, controller.signal);
    if (delivery === 'unverified') {
      pending.resolve({ ...handle, agentId: 'foreign', async *stream() {}, async wait() { return result; }, async cancel() {} });
      await send;
    }
    controller.abort();
    const release = reservation.release();
    assert.equal(reservation.release(), release);
    if (delivery === 'rejected') {
      await setImmediate();
      assert.equal(reads, 0);
      pending.reject(abort);
      await assert.rejects(send, abort);
    }
    await assert.rejects(release, { reason: { code: 'uncertain', phase: 'cleanup', action: 'stop' } });
    assert.deepEqual([reservation.pending, reads, cancels], [true, 1, 0]);
    await assert.rejects(reservation.release(), { reason: { code: 'uncertain', phase: 'cleanup', action: 'stop' } });
    assert.deepEqual([reservation.pending, reads, cancels], [true, 2, 0]);
    status = 'cancelled';
    await reservation.release();
    assert.deepEqual([reservation.pending, reads, cancels], [false, 3, 0]);
  });
}
