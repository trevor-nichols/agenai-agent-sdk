// ------------------------------------------------------------------------------------------------
//                runSelectionPublication.test.ts - Attribute each terminal to its original Cursor send
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { parseAgentSessionId, parseAgentTurnId } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';
import { parseCursorRunSelection, type CursorRunSelection } from '@agen-ai/provider-cursor';
import type { ModelSelection, Run, RunResult, SDKMessage, SendOptions } from '@cursor/sdk';
import type { CursorAgent, CursorSdkModule } from '../src/node/index.js';
import { collect, events, open, sessionInput, turn } from './support.js';
import { selectField } from './support/parameterMenus.js';

const primary = 'agent-primary';
const usage = { inputTokens: 7, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 10 };
const completed = { outcome: 'completed', structuredOutput: { kind: 'not_requested' } };
const simple = ['turn.started', 'usage.observed', 'turn.completed'];

// Keep the SDK's mutable native values separate from the expected receipt. In particular,
// wait can return the very same model object as the handle before the stream ends.
function nativeRun(name: string, agentId = primary) {
  const id = `run-${name}`, requestId = `request-${name}`;
  const model = { id: `model-${name}`, params: [{ id: 'fast', value: 'false' }], maxMode: false };
  const expected = { kind: 'reported', source: 'handle_and_result', agentId, runId: id, requestId,
    model: structuredClone(model) } satisfies CursorRunSelection;
  const result: RunResult = { id, requestId, model, status: 'finished', usage };
  const init = { type: 'system', subtype: 'init', agent_id: agentId, run_id: id, model: structuredClone(model) } satisfies SDKMessage;
  const messages: SDKMessage[] = [];
  const streaming = Promise.withResolvers<void>();
  const calls = { stream: 0, wait: 0, cancel: 0, steer: [] as string[] };
  const control: { options?: SendOptions; beforeResult?: () => void | Promise<void>; drain?: () => Promise<void>; steer?: Run['steer'] } = {};
  async function* read() {
    streaming.resolve();
    yield* messages;
    await control.drain?.();
  }
  const handle = {
    agentId, id, requestId, model, status: 'running',
    supports: () => true, unsupportedReason: () => undefined,
    conversation: () => assert.fail('unexpected history read'),
    onDidChangeStatus: () => assert.fail('unexpected subscription'),
    stream() { calls.stream++; return read(); },
    async wait() { calls.wait++; await control.beforeResult?.(); return result; },
    async cancel() { calls.cancel++; },
    async steer(text) {
      calls.steer.push(text);
      assert(control.steer);
      return control.steer(text);
    },
  } satisfies Run;
  return { handle, result, init, messages, streaming, control, calls, expected };
}

type NativeRun = ReturnType<typeof nativeRun>;
const once = { stream: 1, wait: 1, cancel: 0, steer: [] };

// Each group is a single SDK agent handle, including replacements returned by Agent.resume.
async function application(t: TestContext, ...groups: NativeRun[][]) {
  const openings: Array<{ resume?: string; model?: ModelSelection }> = [];
  const sends: unknown[] = [];
  const closes: string[] = [];
  const unknownFields: string[] = [];
  function agent(model?: ModelSelection, resume?: string): CursorAgent {
    const runs = groups[openings.length]!;
    openings.push({ model, resume });
    const agentId = runs[0]!.expected.agentId;
    let next = 0;
    const close = () => { closes.push(agentId); };
    return {
      agentId, get model() { return assert.fail('agent defaults are not run evidence'); },
      async send(message, options) {
        sends.push({ message, mode: options?.mode, override: options && 'model' in options });
        const run = runs[next++]!;
        run.control.options = options;
        return run.handle;
      },
      close, async [Symbol.asyncDispose]() { close(); },
    };
  }
  const sdk: CursorSdkModule = {
    version: '1.4.2',
    Agent: {
      async create(options) { return agent(options.model); },
      async resume(id, options) { return agent(options?.model, id); },
    },
    Cursor: { models: { async list() { return [{ id: 'auto', displayName: 'Auto' }, { id: 'requested', displayName: 'Requested' }]; } } },
  };
  const { instance, registry } = await open({ sdk: async () => sdk, onDiagnostic({ reasonCode, fieldPath }) {
    if (reasonCode === 'cursor_native_field_unknown' && fieldPath) unknownFields.push(fieldPath);
  } });
  t.after(async () => {
    assert.equal(await registry.dispose(), undefined);
    assert.deepEqual(closes.sort(), groups.map(([run]) => run!.expected.agentId).sort());
    assert.deepEqual(sends, groups.flat().map(() => ({ message: { text: turn.parts[0].text }, mode: 'plan', override: false })));
    for (const run of groups.flat()) assert.deepEqual(run.calls, { ...once, steer: run.control.steer ? ['Continue.'] : [] });
  });
  return { instance, openings, unknownFields };
}

function terminal(outputs: AgentProviderOutput[], expected: CursorRunSelection, sequence = simple) {
  assert.deepEqual(outputs.map(output => output.kind === 'event' ? output.event.type : output.kind), sequence);
  const last = outputs.at(-1);
  assert(last?.kind === 'event' && last.event.type === 'turn.completed');
  for (const prior of outputs.slice(0, -1)) assert(prior.kind === 'event' && prior.evidence === undefined);
  if (!sequence.includes('runtime.error')) assert.deepEqual(last.event.payload, completed);
  assert(last.evidence, 'expected run selection evidence on turn.completed');
  assert.deepEqual(parseCursorRunSelection(last.evidence), expected);
  return last.event;
}

test('successive sends, a replacement handle and a resumed conversation each report their own native model', async (t) => {
  const first = nativeRun('first'), second = nativeRun('second'), changed = nativeRun('changed'), resumed = nativeRun('resumed');
  const { instance, openings } = await application(t, [first, second], [changed], [resumed]);
  const session = await instance.adapter.createSession(sessionInput);
  const firstOutput = await collect(session.startTurn(turn).outputs);
  const next = { ...turn, turnId: parseAgentTurnId('turn:second') };
  const secondOutput = await collect(session.startTurn(next).outputs);

  assert(session.configuration.kind === 'selectable');
  const catalog = await session.configuration.listConfiguration();
  assert.deepEqual(await session.configuration.applyConfigurationSelection({ selection: {
    key: 'model', expectedCatalogRevision: catalog.revision, expectedFieldRevision: selectField(catalog, 'model').revision,
    value: { fieldKind: 'single_select', optionId: 'requested' },
  } }), { status: 'completed' });
  const after = { ...turn, turnId: parseAgentTurnId('turn:changed') };
  const changedOutput = await collect(session.startTurn(after).outputs);
  assert.equal(await session.close({ reason: 'idle' }), undefined);

  const resume = instance.adapter.resumption;
  assert(resume.kind === 'supported');
  const sessionId = parseAgentSessionId('session:resumed');
  const restored = await resume.resumeSession({ ...sessionInput, sessionId, binding: session.binding });
  const resumedOutput = await collect(restored.startTurn(turn).outputs);
  assert.deepEqual(openings, [
    { model: { id: 'auto' }, resume: undefined }, { model: { id: 'requested' }, resume: primary },
    { model: { id: 'auto' }, resume: primary },
  ]);
  assert.equal(terminal(firstOutput, first.expected).turnId, turn.turnId);
  assert.equal(terminal(secondOutput, second.expected).turnId, next.turnId);
  assert.equal(terminal(changedOutput, changed.expected).turnId, after.turnId);
  assert.equal(terminal(resumedOutput, resumed.expected).sessionId, sessionId);
});

test('overlapping agents using the same portable turn ID settle in reverse order', async (t) => {
  const first = nativeRun('left'), second = nativeRun('right', 'agent-right');
  const release = Promise.withResolvers<void>();
  first.control.drain = () => release.promise;
  first.control.beforeResult = () => release.promise;
  const { instance } = await application(t, [first], [second]);
  const left = await instance.adapter.createSession(sessionInput);
  const sessionId = parseAgentSessionId('session:right');
  const right = await instance.adapter.createSession({ ...sessionInput, sessionId });
  const pending = collect(left.startTurn(turn).outputs);
  try {
    await first.streaming.promise;
    const output = await collect(right.startTurn(turn).outputs);
    assert.equal(terminal(output, second.expected).sessionId, sessionId);
  } finally { release.resolve(); }
  assert.equal(terminal(await pending, first.expected).sessionId, sessionInput.sessionId);
});

for (const mode of ['same run', 'queued success', 'queued failure'] as const) test(`${mode} preserves usage and primary attribution`, async (t) => {
  const queued = mode !== 'same run';
  const failed = mode === 'queued failure';
  let irrelevantReads = 0;
  const run = nativeRun('original');
  const follow = nativeRun('queued');
  const release = Promise.withResolvers<void>();
  run.control.drain = () => release.promise;
  run.control.beforeResult = () => release.promise;
  run.messages.push({ type: 'assistant', agent_id: primary, run_id: run.handle.id,
    message: { role: 'assistant', content: [{ type: 'text', text: 'Before steering.' }] } });
  if (queued) {
    // Even an init echoing the original IDs on the follow-up stream is not a primary observation.
    follow.messages.push(follow.init, { ...follow.init, run_id: run.handle.id });
    if (failed) {
      follow.result.status = 'error';
      follow.result.error = { message: 'Queued execution failed.' };
    }
    Object.defineProperty(follow.result, failed ? 'result' : 'error', {
      enumerable: false, get() { irrelevantReads++; throw new Error('Unused queued property'); },
    });
    follow.result.usage = { ...usage, inputTokens: 13, outputTokens: 5, totalTokens: 18 };
    run.control.steer = async () => ({ outcome: 'queued', run: follow.handle });
  } else {
    run.control.steer = async (text) => {
      const delta = run.control.options!.onDelta!;
      await delta({ update: { type: 'turn-ended' } });
      await delta({ update: { type: 'user-message-appended', userMessage: { type: 'user_message', session_id: primary, text } } });
      return 'complete_delivered';
    };
  }
  const { instance } = await application(t, [run]);
  const session = await instance.adapter.createSession(sessionInput);
  assert(session.steering.kind === 'supported');
  const pending = collect(session.startTurn(turn).outputs);
  try {
    await run.streaming.promise;
    const receipt = await session.steering.steerTurn({ turnId: turn.turnId, parts: [{ type: 'text', text: 'Continue.' }] });
    assert.equal(receipt.status, queued ? 'delivery_uncertain' : 'delivered');
  } finally { release.resolve(); }
  const outputs = await pending;
  const observed = events(outputs);
  assert.deepEqual(follow.calls, queued ? once : { ...once, stream: 0, wait: 0 });
  assert.deepEqual(observed.flatMap(event => event.type === 'content.delta' ? [event.payload.delta] : []), ['Before steering.']);
  const measurement = observed.find(event => event.type === 'usage.observed')?.payload.measurement;
  assert(measurement?.kind === 'delta');
  for (const [key, value] of [['inputTokens', queued ? 20 : 7], ['outputTokens', queued ? 8 : 3]] as const) {
    assert.deepEqual(measurement.counters[key], { kind: 'at_least', value, reasons: ['coverage_unknown'] });
  }
  const last = terminal(outputs, run.expected, ['turn.started', 'item.started', 'content.delta', 'item.completed',
    'usage.observed', ...(failed ? ['runtime.error'] : []), 'turn.completed']);
  assert.equal(irrelevantReads, 0);
  if (failed) {
    const error = observed.find(event => event.type === 'runtime.error')?.payload.error;
    assert.equal(error?.message, 'Queued execution failed.');
    assert.deepEqual(last.payload, { ...completed, outcome: 'failed', error });
  }
});

for (const contrary of [false, true]) test(`only a correlated original init can contradict the model (conflict: ${contrary})`, async (t) => {
  const run = nativeRun('init');
  const different = { ...run.init, model: { ...run.init.model, maxMode: true } };
  run.messages.push({ ...different, agent_id: 'agent-child' }, { ...different, run_id: 'run-other' },
    run.init, ...(contrary ? [different] : []), run.init);
  const { instance } = await application(t, [run]);
  const session = await instance.adapter.createSession(sessionInput);
  terminal(await collect(session.startTurn(turn).outputs), contrary ? { kind: 'conflict', reason: 'model' } : run.expected);
});

test('an automatic summary is a compaction item within the original prompt', async (t) => {
  const run = nativeRun('summary');
  for (const status of ['running', 'completed'] as const) {
    run.messages.push({ type: 'summary', agent_id: primary, run_id: 'run-summary', status });
  }
  const { instance } = await application(t, [run]);
  const session = await instance.adapter.createSession(sessionInput);
  const outputs = await collect(session.startTurn(turn).outputs);
  terminal(outputs, run.expected, ['turn.started', 'item.started', 'item.completed', 'usage.observed', 'turn.completed']);
  const item = events(outputs).find(event => event.type === 'item.completed')?.payload;
  assert(item?.itemKind === 'context_compaction');
  assert.deepEqual(item.details, { trigger: 'automatic' });
});

for (const reason of ['agent_id', 'run_id', 'request_id'] as const) test(`primary identity conflict: ${reason}`, async (t) => {
  const run = nativeRun('identity');
  if (reason === 'agent_id') run.handle.agentId = 'agent-unbound';
  if (reason === 'run_id') run.result.id = 'run-unrelated';
  if (reason === 'request_id') run.result.requestId = 'request-unrelated';
  const { instance } = await application(t, [run]);
  const session = await instance.adapter.createSession(sessionInput);
  terminal(await collect(session.startTurn(turn).outputs), { kind: 'conflict', reason });
});

for (const source of ['result', 'init'] as const) test(`unknown ${source} selection data is rejected before native projection`, async (t) => {
  const run = nativeRun('extended');
  const model = { ...run.handle.model, futureVariant: 'extended' };
  if (source === 'result') run.result.model = model;
  else run.messages.push({ ...run.init, model });
  const { instance, unknownFields } = await application(t, [run]);
  const session = await instance.adapter.createSession(sessionInput);
  const outputs = await collect(session.startTurn(turn).outputs);
  assert.deepEqual(unknownFields, [`${source === 'result' ? 'runResult' : 'stream'}.model.futureVariant`]);
  terminal(outputs, { kind: 'unavailable', reason: 'invalid' });
});

test('duplicate result parameter IDs cannot fall back to the valid handle', async (t) => {
  const run = nativeRun('duplicate');
  run.result.model = { ...run.handle.model, params: [{ id: 'fast', value: 'false' }, { id: 'fast', value: 'true' }] };
  const { instance } = await application(t, [run]);
  const session = await instance.adapter.createSession(sessionInput);
  terminal(await collect(session.startTurn(turn).outputs), { kind: 'unavailable', reason: 'invalid' });
});

test('mutating a shared parameter before wait returns conflicts with the already captured handle', async (t) => {
  const run = nativeRun('shared');
  run.control.beforeResult = () => { run.handle.model.params[0]!.value = 'true'; };
  const { instance } = await application(t, [run]);
  const session = await instance.adapter.createSession(sessionInput);
  terminal(await collect(session.startTurn(turn).outputs), { kind: 'conflict', reason: 'model' });
});

test('the settled wait and original handle survive mutation while the stream is draining', async (t) => {
  const run = nativeRun('snapshot');
  const settled = Promise.withResolvers<void>();
  run.control.beforeResult = settled.resolve;
  run.control.drain = async () => {
    await settled.promise;
    await tick(); // Drain wait settlement callbacks while the stream is still open.
    run.handle.id = run.result.id = 'run-replaced';
    run.handle.requestId = run.result.requestId = 'request-replaced';
    run.handle.model.params[0]!.value = 'true';
    run.handle.model.id = 'model-replaced';
  };
  const { instance } = await application(t, [run]);
  const session = await instance.adapter.createSession(sessionInput);
  terminal(await collect(session.startTurn(turn).outputs), run.expected);
});
