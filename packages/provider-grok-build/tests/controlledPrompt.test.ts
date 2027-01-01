// ------------------------------------------------------------------------------------------------
//                controlledPrompt.test.ts - One Grok Build prompt at the real queued ACP write and response hooks
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { PassThrough, Writable } from 'node:stream';
import test, { type TestContext } from 'node:test';

import { createAcpClient } from '@agen-ai/acp-transport';
import { createAcpStandardSessionOperations } from '@agen-ai/acp-transport/client';
import { parseAgentInstanceId, parseAgentSessionId, parseAgentTurnId } from '@agen-ai/agent-protocol';
import { ControlError, controlReason, createControlReceipt, type ProviderRunTurnContext } from '@agen-ai/provider-kit';

import { grokBuildControlSchema, parseGrokBuildControlReceipt } from '../src/controlReceipt.js';
import type { GrokBuildControlField } from '../src/controlTypes.js';
import { captureGrokBuildTurn, createGrokBuildPromptControl } from '../src/node/controls/prompt.js';
import type { GrokBuildControlRuntime } from '../src/node/controls/runtime.js';
import { createGrokBuildSessionMaterializationRuntime } from '../src/node/materializationRuntime.js';
import { createInitialGrokBuildTurn } from '../src/node/turnInitialization.js';
import { createGrokBuildTurnPublication } from '../src/node/turnPublication.js';
import { isGrokBuildPromptUsage, readGrokBuildPromptUsage } from '../src/promptUsage.js';

const info = '_x.ai/session/info';
const model = 'grok-4';
const samplingModel = 'grok-4-fast';
const sessionId = parseAgentSessionId('controlled-sdk-session');
const turnId = parseAgentTurnId('controlled-task');
const promptId = 'agenai-turn-' + turnId;
const workingDirectory = process.cwd();
const usage = {
  inputTokens: 12, outputTokens: 8, totalTokens: 20, cachedReadTokens: 4, cacheCreationTokens: 3,
  reasoningTokens: 2, modelCalls: 2, numTurns: 77, usageIsIncomplete: false,
  modelUsage: { 'grok-other': { inputTokens: 5, outputTokens: 3 } },
};

async function fixture(t: TestContext, options: {
  result?: object;
  onReserve?: () => void;
  beforeWrite?: () => void;
} = {}) {
  const reservationId = randomUUID();
  const selection = { reservationId, model };
  const observer = createControlReceipt(grokBuildControlSchema, {
    launchId: randomUUID(), proposalRevision: 'trial', runtime: { route: 'api-key', version: 'test' },
    selection: { ...selection, samplingModel }, requireBeforeInput: ['model', 'samplingModel', 'reservationId'],
  });
  observer.sent('reservationId', 'session/new._meta.sessionId', reservationId);
  observer.sent('model', 'session/new._meta.modelId', model);
  observer.bind({ sessionId: reservationId });
  observer.reported('reservationId', info, reservationId);
  observer.reported('model', 'configOptions', model);
  observer.reported('samplingModel', info, samplingModel);
  let sent = false;
  let revision = 0;
  let idle: number | undefined;
  let opened = 0;
  const guards: (() => void)[] = [];
  const check = () => { for (const guard of guards) guard(); };
  const control: GrokBuildControlRuntime = {
    account() {}, route: 'harness-login',
    execution: { observer, selection, sessionId, check, expiresAtMs: Date.now() + 30_000,
      reserveSend() { options.onReserve?.(); check(); observer.dispatch(); } },
    reservationId, nativeSessionId: reservationId, workingDirectory, check, guard(fn) { guards.push(fn); }, version: 'test',
    safe: value => !value.includes('private'), sent: () => sent, dispatched() { sent = true; }, canClose: () => true,
    launch: {} as never, closed() {}, pending() {}, owned() {}, invalidate() { assert.fail(); },
    pairs: {
      async verifyIdle() { idle = revision; observer.reported('samplingModel', info, samplingModel); },
      check() { if (revision !== idle) throw new ControlError('stale', 'send'); },
    } as never,
  };

  const frames: { method: string; id: string; params: object }[] = [];
  const stdout = new PassThrough();
  const blocked = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const client = createAcpClient({
    stdout, schemaChannel: 'unstable', schemaProfile: 'v0.11.4', outboundRequestIdPrefix: 'agenai-grok-', unmatchedResponses: 'ignore',
    stdin: new Writable({ write(bytes, _encoding, done) {
      const frame = JSON.parse(String(bytes));
      if (frame.method === 'session/cancel') {
        blocked.resolve();
        void release.promise.then(() => done());
        return;
      }
      frames.push(frame);
      done();
      const respond = (result: unknown) => stdout.write(JSON.stringify({ jsonrpc: '2.0', id: frame.id, result }) + '\n');
      respond(options.result ?? { stopReason: 'end_turn', _meta: { sessionId: reservationId, requestId: promptId, promptId, usage } });
      respond({ stopReason: 'cancelled', _meta: { usage: { inputTokens: 9999 } } });
    } }),
  });
  const runtime = createGrokBuildSessionMaterializationRuntime({
    context: { sessionId, instanceId: parseAgentInstanceId('controlled-grok') }, workingDirectory,
    async materialize() {
      opened++;
      return {
        control, client, providerThreadId: reservationId, workspaceRoot: workingDirectory, resumed: false,
        prompt: createAcpStandardSessionOperations(client).prompt,
        environment: { async resolveReferences() { return { async revalidate() {} }; }, assertCurrent() {} },
        sessionState: () => ({}), modeObservation: () => ({}), setMode: () => assert.fail(),
        readBranchPosition: () => assert.fail(), isIdle: () => true, async drainOnExit() {}, async assertAuthority() {},
        bindTurnRoute: () => () => undefined, failure: new Promise<Error>(() => {}), async dispose() {},
      } as never;
    },
  });
  t.after(async () => { release.resolve(); await runtime.dispose(); await client.dispose(); assert.equal(opened, 1); });
  const original = [{ type: 'text', text: 'private first line' }, { type: 'text', text: 'second line' }] as const;
  const parts = original.map(part => ({ ...part, text: String(part.text) }));
  const command: ProviderRunTurnContext = {
    sessionId, workingDirectory, providerConversationId: reservationId, configuration: { kind: 'default' } as never,
    ...captureGrokBuildTurn({ turnId, interactionMode: 'default', parts, onProviderExecutionStarted: options.beforeWrite }),
  };
  parts[0]!.text = 'mutated';
  await runtime.ensureStarted(command, null);
  const start = () => createInitialGrokBuildTurn({
    command, dependencies: { runtime, now: () => new Date(), cancelGraceMs: 1_000, publication: createGrokBuildTurnPublication(),
      readConfiguration: () => assert.fail(), onPreparationSettled() {}, state: { materializationRevision: null, retainedTurn: null } },
  });
  const block = async () => {
    const pending = client.notify('session/cancel', { sessionId: reservationId });
    await blocked.promise;
    return async () => { release.resolve(); await pending; };
  };
  const receipt = () => parseGrokBuildControlReceipt(observer.receipt());
  const reports = (field: GrokBuildControlField) => receipt().observations.flatMap(item =>
    item.kind === 'reported' && item.field === field ? [item.value] : []);
  return { start, receipt, reports, block, command, runtime, control, observer, reservationId, frames, supersede() { revision++; } };
}

test('the original ACP prompt binds one exact request and captures only its first prompt usage delta', async t => {
  const f = await fixture(t);
  const turn = await f.start();
  assert.equal((await turn.promptSettlement).kind, 'completed');
  f.observer.settle('completed');
  const receipt = f.receipt();
  assert.equal(receipt.invalidation, undefined);
  assert.deepEqual(receipt.ids, { sessionId: f.reservationId, requestId: f.frames[0]!.id, turnId: promptId });
  assert.deepEqual(f.frames, [{ jsonrpc: '2.0', method: 'session/prompt', id: 'agenai-grok-1', params: {
    sessionId: f.reservationId, prompt: [{ type: 'text', text: 'private first line\nsecond line' }],
    _meta: { promptId, requestId: promptId },
  } }]);
  assert.deepEqual(f.reports('promptResult'), ['end_turn']);
  assert.deepEqual(f.reports('promptUsage'), [{
    revision: 'grok-prompt-usage-1', accounting: 'delta', scope: 'turn', descendants: 'unknown', auxiliary: 'unknown',
    kind: 'measured', incomplete: false,
    counts: { inputTokens: 12, outputTokens: 8, cacheRead: 4, cacheCreation: 3, reasoningTokens: 2, modelCalls: 2 },
    models: [{ modelId: 'grok-other', inputTokens: 5, outputTokens: 3 }],
  }]);
  assert.doesNotMatch(JSON.stringify(receipt), /private|second line|mutated|9999|numTurns/u);
  await turn.runtimeAccess.complete();
  await f.runtime.stop();
  await assert.rejects(f.runtime.prepareTurn(f.command, f.reservationId));
  await assert.rejects(f.runtime.ensureStarted(f.command, f.reservationId));
});

test('an update while queued or inside final consent prevents any ACP prompt write', async t => {
  for (const source of ['queue', 'callback', 'reserve']) {
    const f = await fixture(t, {
      beforeWrite() { if (source === 'callback') f.supersede(); },
      onReserve() { if (source === 'reserve') f.supersede(); },
    });
    const unblock = await f.block();
    const turn = await f.start();
    if (source === 'queue') f.supersede();
    await unblock();
    assert.equal((await turn.promptSettlement).kind, 'failed');
    assert.equal(f.receipt().send, 'refused');
    assert.equal(f.receipt().refusal?.code, 'stale');
    assert.deepEqual(f.frames, []);
    await turn.runtimeAccess.complete();
  }
});

test('a mutated nested prompt or changed transport ID cannot enter the writer', async t => {
  const f = await fixture(t);
  const lease = await f.runtime.prepareTurn(f.command, f.reservationId);
  const params = { sessionId: f.reservationId, prompt: [{ type: 'text' as const, text: 'private first line\nsecond line' }],
    _meta: { promptId, requestId: promptId } };
  const prompt = createGrokBuildPromptControl(f.control, f.command, lease, params, new AbortController().signal);
  await prompt.prepare();
  const context = { requestId: 'agenai-grok-1' };
  prompt.onRequestDispatch(context);
  assert.throws(() => prompt.beforeWrite({ requestId: 'agenai-grok-2' }), ControlError);
  params.prompt[0]!.text = 'unapproved';
  assert.throws(() => prompt.beforeWrite(context), ControlError);
  params.prompt[0]!.text = 'private first line\nsecond line';
  params._meta.requestId = 'other';
  assert.throws(() => prompt.beforeWrite(context), ControlError);
  assert.equal(f.receipt().send, 'prepared');
  assert.deepEqual(f.frames, []);
  await lease.complete();
});

test('a queued cancellation or expired deadline consumes no prompt approval', async t => {
  for (const reason of ['canceled', 'expired']) {
    const f = await fixture(t);
    const lease = await f.runtime.prepareTurn(f.command, f.reservationId);
    const abort = new AbortController();
    const params = { sessionId: f.reservationId, prompt: [{ type: 'text' as const, text: 'private first line\nsecond line' }],
      _meta: { promptId, requestId: promptId } };
    const command = reason === 'expired' ? { ...f.command, deadlineAt: new Date(0).toISOString() } : f.command;
    const prompt = createGrokBuildPromptControl(f.control, command, lease, params, abort.signal);
    const refused = (error: unknown) => error instanceof ControlError && error.reason.code === reason;
    if (reason === 'expired') await assert.rejects(prompt.prepare(), refused);
    else {
      await prompt.prepare();
      const context = { requestId: 'agenai-grok-1' };
      prompt.onRequestDispatch(context);
      abort.abort();
      assert.throws(() => prompt.beforeWrite(context), refused);
    }
    assert.equal(f.receipt().send, 'prepared');
    assert.deepEqual(f.frames, []);
    await lease.complete();
  }
});

test('the primary prompt model checks the sampling ID independently of picker and usage IDs', async t => {
  for (const [modelId, outcome, evidence] of [
    [model, 'mismatch', [model]],
    ['grok-unexpected', 'mismatch', ['grok-unexpected']],
    ['private-model', 'mismatch', ['conflict']],
    [null, 'mismatch', ['conflict']],
    [samplingModel, 'matched', [samplingModel]],
    [undefined, 'matched', []],
  ] as const) {
    const f = await fixture(t, { result: { stopReason: 'end_turn', _meta: { promptId, modelId, usage } } });
    const turn = await f.start();
    assert.equal((await turn.promptSettlement).kind, 'completed');
    f.observer.settle('completed');
    await turn.runtimeAccess.complete();
    const receipt = f.receipt();
    assert.deepEqual(receipt.invalidation, outcome === 'mismatch'
      ? controlReason('mismatch', 'observe', 'samplingModel') : undefined);
    assert.equal(receipt.fields.find(row => row.field === 'samplingModel')?.outcome, outcome);
    assert.equal(receipt.fields.find(row => row.field === 'model')?.outcome, 'matched');
    const facts = receipt.observations.flatMap(item => (item.kind === 'reported' || item.kind === 'conflict')
      && item.field === 'samplingModel' && item.source === 'session/prompt._meta.modelId'
      ? [item.kind === 'reported' ? item.value : 'conflict'] : []);
    assert.deepEqual(facts, evidence);
    assert.doesNotMatch(JSON.stringify(receipt), /private-model/u);
    assert.equal(receipt.terminal, 'completed');
    assert.deepEqual(f.reports('promptResult'), ['end_turn']);
    assert.deepEqual(f.reports('promptUsage'), [readGrokBuildPromptUsage({ usage }, () => true)]);
  }
});

test('foreign prompt results cannot contribute counts and absent usage never borrows top-level totals', async t => {
  for (const meta of [{ sessionId: 'other', usage }, { promptId: 'child', usage }, { requestId: 'other', usage }, {}]) {
    const resultMeta = 'usage' in meta ? { modelId: 'grok-child', ...meta } : meta;
    const f = await fixture(t, { result: { stopReason: 'end_turn', _meta: resultMeta, usage } });
    const turn = await f.start();
    const settled = await turn.promptSettlement;
    assert.equal(settled.kind, 'usage' in meta ? 'rejected' : 'completed');
    f.observer.settle(settled.kind === 'completed' ? 'completed' : 'failed');
    if ('usage' in meta) {
      assert.equal(f.receipt().invalidation?.code, 'mismatch');
      assert.deepEqual(f.reports('samplingModel'), [samplingModel, samplingModel]);
      assert.deepEqual(f.reports('promptUsage'), []);
      assert.deepEqual(f.reports('promptResult'), []);
    } else assert.deepEqual(f.reports('promptUsage'), [readGrokBuildPromptUsage(undefined, () => true)]);
    await turn.runtimeAccess.complete();
  }
});

for (const [source, claim] of [
  ['matching', { prompt_id: promptId, _meta: { promptId } }],
  ['null alias', { prompt_id: null, _meta: { promptId } }],
  ['other', { prompt_id: 'background' }],
  ['conflicting', { prompt_id: 'background', _meta: { promptId } }],
  ['conflicting metadata', { promptId, _meta: { prompt_id: 'background' } }],
  ['malformed', { prompt_id: 0, _meta: { promptId } }],
  ['null primary', { prompt_id: promptId, _meta: { promptId: null } }],
] as const) {
  test(`the final prompt checks all ID claims before reporting evidence — ${source}`, async t => {
    const accepted = source === 'matching' || source === 'null alias';
    const f = await fixture(t, { result: { stopReason: 'end_turn', ...claim,
      _meta: { ...('_meta' in claim && claim._meta), usage, modelId: samplingModel } } });
    const turn = await f.start();
    const settled = await turn.promptSettlement;
    assert.equal(settled.kind, accepted ? 'completed' : 'rejected');
    f.observer.settle(accepted ? 'completed' : 'failed');
    assert.equal(f.receipt().invalidation?.code, accepted ? undefined : 'mismatch');
    assert.deepEqual(f.reports('promptResult'), accepted ? ['end_turn'] : []);
    assert.deepEqual(f.reports('promptUsage'), accepted ? [readGrokBuildPromptUsage({ usage }, () => true)] : []);
    if (!accepted) assert.deepEqual(f.reports('samplingModel'), [samplingModel, samplingModel]);
    await turn.runtimeAccess.complete();
  });
}

test('usage distinguishes absent, partial, hidden and contradictory native counters', () => {
  const read = (value: unknown) => readGrokBuildPromptUsage({ usage: value }, label => !label.includes('private'));
  assert.equal(read(null).kind, 'not_reported');
  assert.equal(read({ costUsdTicks: 1 }).kind, 'unrecognized');
  assert.equal(read({ usageIsIncomplete: true, inputTokens: 0 }).kind, 'incomplete');
  for (const bad of [{ inputTokens: -1 }, { numTurns: 1.5 }, { totalTokens: 3 }, { cachedReadTokens: 10 },
    { modelUsage: { hidden: { outputTokens: 10 } } }, { reasoningTokens: 9 }, { usageIsIncomplete: 'yes' }]) {
    assert.equal(read({ ...usage, ...bad }).kind, 'invalid');
  }
  const partial = read({ ...usage, usageIsIncomplete: true, totalTokens: 3, modelUsage: { private: { inputTokens: 4 } } });
  assert.equal(partial.kind, 'measured');
  assert.equal(partial.incomplete, true);
  assert.ok(!partial.models);
  assert.equal(isGrokBuildPromptUsage(partial), true);
  assert.equal(isGrokBuildPromptUsage({ ...partial, numTurns: 8 }), false);
  assert.equal(isGrokBuildPromptUsage({ ...partial, counts: { inputTokens: -1 } }), false);
});

test('complete prompt totals bound known token components even when a counterpart is missing', () => {
  const read = (value: unknown) => readGrokBuildPromptUsage({ usage: value }, () => true);
  for (const inconsistent of [
    { inputTokens: 12, totalTokens: 3 }, { outputTokens: 4, inputTokens: null, totalTokens: 3 },
    { inputTokens: 2, reasoningTokens: 2, totalTokens: 3 },
    { cachedReadTokens: 1, cacheCreationTokens: 2, outputTokens: 1, totalTokens: 3 },
    { cachedReadTokens: 1, cacheCreationTokens: 2, reasoningTokens: 1, totalTokens: 3 },
    { inputTokens: 1, outputTokens: 1, totalTokens: 3 },
  ]) {
    assert.equal(read(inconsistent).kind, 'invalid');
    assert.equal(read({ modelUsage: { model: inconsistent } }).kind, 'invalid');
    const partial = read({ ...inconsistent, usageIsIncomplete: true });
    assert.equal(partial.kind, 'measured');
    assert.equal(partial.incomplete, true);
    assert.ok(isGrokBuildPromptUsage(partial));
  }
  const sparse = read({ inputTokens: 3, cachedReadTokens: 2, cacheCreationTokens: 1, totalTokens: 4, numTurns: 8, modelCalls: 9 });
  assert.equal(sparse.kind, 'measured');
  assert.deepEqual(sparse.counts, { inputTokens: 3, cacheRead: 2, cacheCreation: 1, modelCalls: 9 });
  assert.equal(read({ outputTokens: 3, reasoningTokens: 2, totalTokens: 3 }).kind, 'measured');
  assert.equal(read({ inputTokens: 0, totalTokens: 0 }).kind, 'measured');
  assert.equal(read({ totalTokens: 3 }).kind, 'not_reported');
});

test('sparse model rows respect exact prompt bounds before disclosure and during portable replay', () => {
  const read = (value: unknown) => readGrokBuildPromptUsage({ usage: value }, label => label !== 'private');
  const modelUsage = { first: { inputTokens: 2 }, second: { cachedReadTokens: 1, reasoningTokens: 1 } };
  assert.equal(read({ totalTokens: 3, modelUsage }).kind, 'invalid');
  assert.equal(read({ totalTokens: 4, inputTokens: 4, modelUsage }).kind, 'invalid');
  assert.equal(read({ inputTokens: 2, modelUsage }).kind, 'invalid');
  assert.equal(read({ outputTokens: 0, modelUsage: { private: { reasoningTokens: 1 } } }).kind, 'invalid');
  const sparse = read({ totalTokens: 4, modelUsage });
  assert.equal(sparse.kind, 'measured');
  assert.deepEqual(sparse.counts, {});
  assert.ok(isGrokBuildPromptUsage(sparse));
  for (const counts of [{ inputTokens: 2 }, { outputTokens: 0 }]) {
    assert.equal(isGrokBuildPromptUsage({ ...sparse, counts }), false);
    assert.equal(isGrokBuildPromptUsage({ ...sparse, counts, incomplete: true }), true);
  }
});

test('a contradictory partial prompt total invalidates usage on reporting and replay without erasing completion', async t => {
  const f = await fixture(t, { result: {
    stopReason: 'end_turn', _meta: { usage: { inputTokens: 12, totalTokens: 3 } },
  } });
  const turn = await f.start();
  assert.equal((await turn.promptSettlement).kind, 'completed');
  f.observer.settle('completed');
  await turn.runtimeAccess.complete();
  const replay = parseGrokBuildControlReceipt(JSON.parse(JSON.stringify(f.receipt())));
  assert.equal(replay.terminal, 'completed');
  assert.equal(replay.invalidation?.field, 'promptUsage');
  assert.equal(replay.invalidation?.code, 'mismatch');
  assert.equal(replay.invalidation?.phase, 'observe');
  assert.deepEqual(f.reports('promptUsage'), [{
    revision: 'grok-prompt-usage-1', accounting: 'delta', scope: 'turn', descendants: 'unknown', auxiliary: 'unknown',
    kind: 'invalid',
  }]);
});

test('cross-scope prompt bounds combine disjoint subsets and count undisclosed model totals', () => {
  const read = (value: unknown) => readGrokBuildPromptUsage({ usage: value }, label => label !== 'private');
  const impossible = [
    { inputTokens: 3, cachedReadTokens: 3, modelUsage: { m: { cacheCreationTokens: 1 } } },
    { totalTokens: 1, modelUsage: { m: { totalTokens: 2, inputTokens: 1 } } },
    { inputTokens: 3, cacheCreationTokens: 2, modelUsage: { a: { cachedReadTokens: 1 }, b: { cachedReadTokens: 1 } } },
    { totalTokens: 4, outputTokens: 1, cachedReadTokens: 3, modelUsage: { private: { cacheCreationTokens: 1 } } },
    { inputTokens: 1, outputTokens: 2, modelUsage: { a: { totalTokens: 2 }, private: { totalTokens: 2 } } },
    { totalTokens: 3, modelUsage: { m: { totalTokens: 2, inputTokens: 1 }, n: { reasoningTokens: 2 } } },
    { inputTokens: 1, modelUsage: { m: { totalTokens: 3, outputTokens: 1 } } },
    { outputTokens: 1, modelUsage: { m: { totalTokens: 3, inputTokens: 1 } } },
    { inputTokens: 10, cachedReadTokens: 8, modelUsage: { m: { inputTokens: 8, cachedReadTokens: 0 } } },
    { inputTokens: 10, cacheCreationTokens: 8, modelUsage: { private: { inputTokens: 8, cacheCreationTokens: 1 } } },
    { outputTokens: 10, reasoningTokens: 8, modelUsage: { m: { outputTokens: 8, reasoningTokens: 0 } } },
    { inputTokens: 10, cachedReadTokens: 4, cacheCreationTokens: 4,
      modelUsage: { m: { inputTokens: 5, cachedReadTokens: 0, cacheCreationTokens: 0 } } },
    { totalTokens: 10, cachedReadTokens: 5, reasoningTokens: 4,
      modelUsage: { m: { totalTokens: 8, cachedReadTokens: 0, reasoningTokens: 0 } } },
  ];
  for (const value of impossible) {
    const partial = read({ ...value, usageIsIncomplete: true });
    assert.equal(partial.kind, 'measured');
    assert.equal(partial.incomplete, true);
    assert.ok(isGrokBuildPromptUsage(partial));
  }
  assert.deepEqual(impossible.filter(value => read(value).kind !== 'invalid'), []);
});

test('cross-scope bounds leave compatible unassigned model tokens and withheld rows private', () => {
  for (const compatible of [
    { inputTokens: 10, cachedReadTokens: 8, modelUsage: { m: { inputTokens: 8 } } },
    { inputTokens: 10, cachedReadTokens: 2, modelUsage: { m: { inputTokens: 8, cachedReadTokens: 0 } } },
    { outputTokens: 10, reasoningTokens: 8, modelUsage: { m: { outputTokens: 8, reasoningTokens: null } } },
    { inputTokens: 10, cachedReadTokens: 4, cacheCreationTokens: 4,
      modelUsage: { m: { inputTokens: 5, cachedReadTokens: 0 } } },
    { totalTokens: 10, cachedReadTokens: 5, reasoningTokens: 4,
      modelUsage: { m: { totalTokens: 8, cachedReadTokens: 4, reasoningTokens: 3 } } },
  ]) assert.equal(readGrokBuildPromptUsage({ usage: compatible }, () => true).kind, 'measured');
  const modelUsage = { m: { totalTokens: 4, inputTokens: 1 }, n: { totalTokens: 3, cachedReadTokens: 1 } };
  const source = { inputTokens: 4, outputTokens: 5, totalTokens: 9, modelUsage };
  const visible = readGrokBuildPromptUsage({ usage: source }, () => true);
  assert.equal(visible.kind, 'measured');
  assert.deepEqual(visible.counts, { inputTokens: 4, outputTokens: 5 });
  assert.deepEqual(visible.models, [{ modelId: 'm', inputTokens: 1 }, { modelId: 'n', cacheRead: 1 }]);
  const hidden = readGrokBuildPromptUsage({ usage: source }, label => label !== 'n');
  assert.equal(hidden.kind, 'measured');
  assert.deepEqual(hidden.counts, visible.counts);
  assert.equal(hidden.models, undefined);
});

test('cross-scope cache contradictions cannot replay as complete measurements', async t => {
  const valid = { inputTokens: 4, cachedReadTokens: 3, modelUsage: { m: { cacheCreationTokens: 1 } } };
  const f = await fixture(t, { result: { stopReason: 'end_turn', _meta: { usage: valid } } });
  const turn = await f.start();
  assert.equal((await turn.promptSettlement).kind, 'completed');
  f.observer.settle('completed');
  await turn.runtimeAccess.complete();
  const receipt = f.receipt();
  const base = readGrokBuildPromptUsage({ usage: valid }, () => true);
  for (const change of [
    { counts: { inputTokens: 3, cacheRead: 3 } },
    { counts: { inputTokens: 10, cacheRead: 8 }, models: [{ modelId: 'm', inputTokens: 8, cacheRead: 0 }] },
    { counts: { outputTokens: 10, reasoningTokens: 8 }, models: [{ modelId: 'm', outputTokens: 8, reasoningTokens: 0 }] },
  ]) {
    const replay = (incomplete: boolean) => parseGrokBuildControlReceipt({
      ...receipt, observations: receipt.observations.map(fact => fact.kind === 'reported' && fact.field === 'promptUsage'
        ? { ...fact, value: { ...base, ...change, incomplete } } : fact),
    });
    assert.equal(replay(true).terminal, 'completed');
    assert.throws(() => replay(false), TypeError);
  }
});
