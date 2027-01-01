// ------------------------------------------------------------------------------------------------
//                controlledAdvanced.test.ts - Controlled Cursor Local creation, send and settlement
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';

import type { AgentStructuredOutputRequest } from '@agen-ai/agent-protocol';
import type { CursorControlHandlers } from '../src/node/index.js';
import { events, turn } from './support.js';
import { assertUsage, controlledRun, terminalOf } from './support/controlledAdvanced.js';

function request(description = 'private-schema') {
  return { kind: 'json_schema', schema: {
    type: 'object', properties: { title: { type: 'string', description } }, required: ['title'], additionalProperties: false,
  } } satisfies AgentStructuredOutputRequest;
}
const value = { title: 'private-value' };
const usage = { inputTokens: 12, outputTokens: 8, totalTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 };
const callbacks = { toolApproval: 'host', mcpElicitation: 'host' } as const;
const handlers: CursorControlHandlers = {
  onToolApproval: (_request, { requestId }) => ({ requestId, kind: 'approved' }),
  onMcpElicitation: (_request, { requestId }) => ({ requestId, action: 'accept' }),
};

// ------------------------------------------------------------------------------------------------
//                Discovery and validation
// ------------------------------------------------------------------------------------------------

for (const peer of ['old', 'unknown', 'unmarked', undefined] as const) {
  test('Cursor Local ' + (peer ?? 'marked') + ' peer preserves omissions, even with registered handlers', async t => {
    const f = await controlledRun(t, { peer, handlers });
    const capability = f.capabilities.turns.structuredOutput;
    if (peer === 'old' || peer === 'unknown') {
      assert.equal(capability.kind, 'unsupported');
      for (const choice of [{ maxSteps: 1 }, { maxOutputTokens: 1 }, { abortOnCancel: true }, { toolApproval: 'host' },
        { mcpElicitation: 'host' }, {}] as const) {
        const rejected = f.prepare(choice, Object.keys(choice).length ? undefined : request());
        assert.equal(rejected.kind, 'rejected');
        assert.equal(rejected.reason.code, 'unsupported');
        assert.equal(rejected.receipt.send, 'refused');
      }
      assert.equal(f.creates.length, 0);
    } else {
      assert.equal(capability.kind, 'supported');
      assert.equal(capability.scope, 'turn');
      if (peer === 'unmarked') assert.equal(f.prepare({ maxSteps: 1 }).kind, 'rejected');
      assert.deepEqual(f.discovery.menu.runOptions, {
        maxSteps: !peer, maxOutputTokens: !peer, abortOnCancel: true, toolApproval: true, mcpElicitation: true,
        structuredOutputModels: ['gpt-5.2'],
      });
    }
    f.hooks.result = { structuredOutput: value };
    const { terminal, outputs, receipt } = await f.execute();
    assert.equal(terminal.outcome, 'completed');
    assert.deepEqual(terminal.structuredOutput, { kind: 'not_requested' });
    assert.doesNotMatch(JSON.stringify(outputs), /private-value/u);
    assert.deepEqual([receipt.send, receipt.cleanup], ['settled', 'confirmed']);
    for (const key of ['onToolApproval', 'onMcpElicitation']) assert.equal(Object.hasOwn(f.creates[0]!.local!, key), false);
    for (const key of ['limits', 'outputSchema', 'signal']) assert.equal(Object.hasOwn(f.sends[0]!, key), false);
  });
}

test('Cursor Local refuses invalid limits, aliases, missing handlers and ineligible models before creation', async t => {
  const f = await controlledRun(t);
  for (const key of ['maxSteps', 'maxOutputTokens']) {
    const overflow = key === 'maxSteps' ? 2 ** 32 : Number.MAX_SAFE_INTEGER + 1;
    for (const bad of [0, -1, 1.5, '1', true, null, overflow, Infinity, NaN]) {
      const result = f.prepare({ [key]: bad });
      assert.equal(result.kind, 'rejected', key + '=' + String(bad));
      assert.equal(result.receipt.send, 'refused');
    }
  }
  for (const bad of [{ toolApproval: true }, { mcpElicitation: 'allow' }, { abortOnCancel: false },
    { limits: { maxSteps: 1 } }, { outputSchema: request().schema }, { structuredOutput: true }]) {
    assert.equal(f.prepare(JSON.parse(JSON.stringify(bad))).kind, 'rejected');
  }
  for (const result of [f.prepare({ toolApproval: 'host' }), f.prepare({ mcpElicitation: 'host' }),
    f.prepare({ model: { id: 'tern-2' } }, request())]) {
    assert.equal(result.kind, 'rejected');
    assert.equal(result.reason.code, 'unsupported');
  }
  assert.equal(f.creates.length, 0);
  assert.equal(f.sends.length, 0);
});

// ------------------------------------------------------------------------------------------------
//                Native limits and terminal output
// ------------------------------------------------------------------------------------------------

for (const limits of [{ maxSteps: 1 }, { maxOutputTokens: 1 }, { maxSteps: 0xffff_ffff, maxOutputTokens: Number.MAX_SAFE_INTEGER }]) {
  test('Cursor sends only selected limits and preserves usage even past a cap ' + JSON.stringify(limits), async t => {
    const f = await controlledRun(t);
    f.hooks.result = { usage };
    const { outputs, receipt, terminal } = await f.execute(limits);
    assert.equal(terminal.outcome, 'completed');
    assertUsage(outputs);
    assert.deepEqual(f.sends[0]?.limits, limits);
    assert.equal(Object.hasOwn(f.creates[0]!, 'limits'), false);
    for (const key of Object.keys(limits)) {
      assert.equal(receipt.fields.find(field => field.field === key)?.outcome, 'unavailable');
    }
  });
}

test('Cursor preserves cumulative usage through reconnect without repeating a capped send', async t => {
  const f = await controlledRun(t);
  f.hooks.stream = async options => {
    await options.onDelta?.({ update: { type: 'text-delta', text: 'First ' } });
    options.local?.onConnectionStateChange?.({ state: 'reconnecting', attempt: 2 });
    options.local?.onConnectionStateChange?.({ state: 'connected' });
    await options.onDelta?.({ update: { type: 'text-delta', text: 'second' } });
  };
  f.hooks.result = { usage: { ...usage, outputTokens: 16, totalTokens: 28 } };
  const { outputs, terminal } = await f.execute({ maxSteps: 1 });
  assert.equal(terminal.outcome, 'completed');
  assert.equal(events(outputs).flatMap(event => event.type === 'content.delta' ? [event.payload.delta] : []).join(''), 'First second');
  assertUsage(outputs, 16);
  assert.deepEqual(f.calls, { wait: 1, stream: 1, cancel: 0 });
});

test('a refused Cursor limit leaves usage unavailable and the approved turn unreplayed', async t => {
  const f = await controlledRun(t);
  f.hooks.result = { status: 'error', error: { code: 'BAD_REQUEST', message: 'Run limit unavailable for this account' } };
  const { terminal, outputs, receipt } = await f.execute({ maxSteps: 1 });
  assert.equal(terminal.outcome, 'failed');
  assert.deepEqual(terminal.structuredOutput, { kind: 'not_requested' });
  assert.deepEqual(events(outputs).flatMap(event => event.type === 'usage.observed' ? [event.payload.measurement.kind] : []),
    ['unavailable']);
  assert.equal(receipt.fields.find(row => row.field === 'maxSteps')?.outcome, 'unavailable');
});

test('a private Cursor schema belongs to one turn and only RunResult.structuredOutput supplies its object', async t => {
  const f = await controlledRun(t);
  const original = request();
  const { launch, submit, close } = await f.open({ maxSteps: 2, maxOutputTokens: 4 }, original);
  original.schema.properties.title.description = 'altered';
  assert.equal(launch.proposal.structuredOutput, 'turn');
  assert.deepEqual(launch.readOutput?.(), request());
  assert.ok(Object.isFrozen(launch.readOutput?.().schema.properties.title));
  f.hooks.result = { structuredOutput: value, result: 'Different final text', usage };
  const outputs = await submit();
  const terminal = terminalOf(outputs);
  assert.equal(terminal.outcome, 'completed');
  assert.deepEqual(terminal.structuredOutput, { kind: 'json', value });
  assertUsage(outputs);
  assert.equal(Object.hasOwn(f.creates[0]!, 'outputSchema'), false);
  assert.deepEqual(f.sends[0]?.outputSchema, request().schema);
  assert.deepEqual(f.sends[0]?.limits, { maxSteps: 2, maxOutputTokens: 4 });
  assert.deepEqual(f.messages, [{ text: turn.parts[0].text }]);
  assert.deepEqual(Object.keys(f.sends[0]!).sort(), ['limits', 'local', 'mode', 'onDelta', 'outputSchema']);
  assert.doesNotMatch(JSON.stringify(outputs), /private-schema/u);
  const receipt = await close();
  assert.equal(receipt.fields.find(row => row.field === 'structuredOutput')?.outcome, 'unavailable');
  assert.deepEqual([receipt.send, receipt.terminal, receipt.cleanup], ['settled', 'completed', 'confirmed']);
});

test('omitted, substituted or unapproved Cursor turn schemas fail before sending', async t => {
  for (const [prepared, presented] of [[request(), undefined], [request(), request('changed')], [undefined, request()]] as const) {
    const f = await controlledRun(t);
    const { submit, close } = await f.open({}, prepared);
    await assert.rejects(submit({ output: presented }));
    assert.equal(f.sends.length, 0);
    await close();
  }
});

test('Cursor never parses fallback text, drops extra keys or publishes redacted structured data as a success', async t => {
  for (const [fields, reason] of [
    [{ result: '{"title":"fallback"}' }, 'missing_output'],
    [{ structuredOutput: { ...value, 'private-extra': true } }, 'schema_mismatch'],
    [{ structuredOutput: JSON.stringify(value) }, 'schema_mismatch'],
    [{ structuredOutput: { title: 1 } }, 'schema_mismatch'],
    [{ structuredOutput: { title: NaN } }, 'invalid_json'],
    [{ structuredOutput: { title: 'withheld-value' } }, 'provider_error'],
    [{ structuredOutput: { title: 'x'.repeat(17_000) } }, 'output_limit_exceeded'],
  ] as const) {
    const f = await controlledRun(t);
    f.hooks.result = fields;
    const { terminal, outputs } = await f.execute({}, request());
    assert.equal(terminal.outcome, 'completed');
    assert.deepEqual(terminal.structuredOutput, { kind: 'unavailable', reason });
    assert.doesNotMatch(JSON.stringify(outputs), /private-|withheld-value/u);
  }
});

test('an unreadable Cursor candidate is never invoked, even with valid fallback text', async t => {
  const f = await controlledRun(t);
  let reads = 0;
  f.hooks.result = { result: '{"title":"fallback"}', get structuredOutput() { reads++; return value; } };
  const { outputs, terminal } = await f.execute({}, request());
  assert.equal(reads, 0);
  assert.deepEqual(terminal.structuredOutput, { kind: 'unavailable', reason: 'invalid_json' });
  assert.doesNotMatch(JSON.stringify(outputs), /private-value/u);
});

test('a Cursor candidate must belong to the approved run, request and model', async t => {
  for (const changed of [{ id: 'different-run' }, { requestId: 'other-request' }, { model: { id: 'tern-2' } }]) {
    const f = await controlledRun(t);
    f.hooks.result = { structuredOutput: value, ...changed };
    const { terminal, receipt, outputs } = await f.execute({}, request());
    assert.deepEqual(terminal.structuredOutput, { kind: 'unavailable', reason: 'provider_error' });
    assert.equal(receipt.invalidation?.code, 'mismatch');
    assert.doesNotMatch(JSON.stringify(outputs), /private-value/u);
  }
});

test('a natively canceled Cursor result retains usage and never promotes a candidate', async t => {
  const f = await controlledRun(t);
  f.hooks.result = { status: 'cancelled', structuredOutput: value, usage };
  const { terminal, outputs, receipt } = await f.execute({ abortOnCancel: true }, request());
  assert.equal(terminal.outcome, 'canceled');
  assert.equal(receipt.terminal, 'canceled');
  assert.deepEqual(terminal.structuredOutput, { kind: 'unavailable', reason: 'incomplete' });
  assertUsage(outputs);
  assert.doesNotMatch(JSON.stringify(outputs), /private-value/u);
});

for (const [code, category, reason] of [
  ['run_limit_reached', 'execution_limit', 'incomplete'],
  ['structured_output_not_json', 'provider', 'invalid_json'],
  ['structured_output_schema_mismatch', 'provider', 'schema_mismatch'],
] as const) {
  test('Cursor ' + code + ' keeps partial text and usage without promoting a candidate or private error', async t => {
    const f = await controlledRun(t);
    f.hooks.stream = async options => { await options.onDelta?.({ update: { type: 'text-delta', text: 'Partial answer' } }); };
    f.hooks.result = { status: 'error', error: { code, message: 'private-error' }, usage, structuredOutput: value };
    const { terminal, outputs, receipt } = await f.execute({ maxSteps: 1 }, request());
    assert.equal(terminal.outcome, 'failed');
    assert.deepEqual([terminal.error?.category, terminal.error?.code], [category, code]);
    assert.deepEqual(terminal.structuredOutput, { kind: 'unavailable', reason });
    assertUsage(outputs);
    assert.match(JSON.stringify(outputs), /Partial answer/u);
    assert.doesNotMatch(JSON.stringify(outputs), /private-/u);
    assert.deepEqual([receipt.send, receipt.terminal, receipt.cleanup], ['settled', 'failed', 'confirmed']);
  });
}

// ------------------------------------------------------------------------------------------------
//                Host decisions stay inside the approved send
// ------------------------------------------------------------------------------------------------

const read = { kind: 'read', path: '/private-path' } as const;
const challenge = {
  serverName: 'offline', mode: 'url', toolCallId: 'call', elicitationId: 'challenge',
  url: 'https://example.invalid/private-url', host: 'example.invalid', message: 'private-challenge',
} as const;

test('revoking consent at the final Cursor guard withholds the prompt, schema and callback grants', async t => {
  const f = await controlledRun(t, { handlers });
  const { submit, close } = await f.open({ ...callbacks, maxSteps: 1, abortOnCancel: true }, request());
  const outputs = await submit({ onProviderExecutionStarted() { f.host.approval = null; } });
  assert.equal(terminalOf(outputs).outcome, 'failed');
  assert.equal(f.sends.length, 0);
  assert.deepEqual(f.messages, []);
  const local = f.creates[0]!.local!;
  assert.deepEqual(await local.onMcpElicitation?.(challenge), { action: 'decline' });
  assert.deepEqual(await local.onToolApproval?.(read, { signal: new AbortController().signal }),
    { kind: 'rejected', reason: 'Tool request declined.' });
  assert.equal((await close()).send, 'refused');
});

test('only the approved Cursor agent receives Local handlers and they answer only while sending', async t => {
  const seen: unknown[] = [];
  const ids = new Set<string>();
  const f = await controlledRun(t, { handlers: {
    onToolApproval(input, { requestId, scope }) {
      seen.push([input, scope]);
      ids.add(requestId);
      return { requestId, kind: 'approved' };
    },
    async onMcpElicitation(input, { requestId, scope }) {
      seen.push([input, scope]);
      ids.add(requestId);
      return { requestId, action: 'accept' };
    },
  } });
  const { submit, close } = await f.open({ ...callbacks, settingSources: [] });
  const local = f.creates[0]?.local;
  assert.deepEqual(local?.settingSources, []);
  assert.ok(local?.onToolApproval && local.onMcpElicitation);
  const { onToolApproval, onMcpElicitation } = local;
  const ask = () => Promise.all([onToolApproval(read, { signal: new AbortController().signal }), onMcpElicitation(challenge)]);
  const denied = [{ kind: 'rejected', reason: 'Tool request declined.' }, { action: 'decline' }];
  assert.deepEqual(await ask(), denied);
  const answers: unknown[] = [];
  f.hooks.beforeHandle = async () => { answers.push(...await ask()); };
  f.hooks.beforeResult = async () => { answers.push(...await ask()); };
  const outputs = await submit();
  assert.equal(terminalOf(outputs).outcome, 'completed');
  assert.deepEqual(await ask(), denied);
  const receipt = await close();
  assert.deepEqual(answers, [{ kind: 'approved' }, { action: 'accept' }, { kind: 'approved' }, { action: 'accept' }]);
  assert.deepEqual(seen, [[read, 'unknown'], [challenge, 'unknown'], [read, 'unknown'], [challenge, 'unknown']]);
  assert.equal(ids.size, 4);
  assert.doesNotMatch(JSON.stringify(outputs), /private-|example.invalid/u);
  for (const id of ids) assert.ok(!JSON.stringify([outputs, receipt]).includes(id));
  for (const key of Object.keys(callbacks)) assert.equal(receipt.fields.find(field => field.field === key)?.outcome, 'unavailable');
  assert.deepEqual(Object.keys(f.sends[0]!.local!), ['onConnectionStateChange']);
});

test('revoking a Cursor launch retires pending private decisions without waiting for the host', { timeout: 5_000 }, async t => {
  const pending = Promise.withResolvers<void>();
  const signals: AbortSignal[] = [];
  function record(signal: AbortSignal): Promise<never> {
    signals.push(signal);
    if (signals.length === 2) pending.resolve();
    return new Promise<never>(() => {});
  }
  const f = await controlledRun(t, { handlers: {
    onToolApproval: (_request, { signal }) => record(signal),
    onMcpElicitation: (_request, { signal }) => record(signal),
  } });
  const { launch, submit, close } = await f.open(callbacks);
  const replies: unknown[] = [];
  f.hooks.beforeResult = async (_options, { local }) => {
    replies.push(...await Promise.all([
      local?.onToolApproval?.(read, { signal: new AbortController().signal }), local?.onMcpElicitation?.(challenge),
    ]));
  };
  const completed = submit();
  await Promise.race([pending.promise, completed.then(() => assert.fail('Missing pending decisions'))]);
  assert.ok(signals.every(signal => !signal.aborted));
  launch.revoke();
  const outputs = await completed;
  assert.ok(signals.every(signal => signal.aborted));
  assert.deepEqual(replies, [{ kind: 'rejected', reason: 'Tool request declined.' }, { action: 'decline' }]);
  assert.equal(terminalOf(outputs).outcome, 'completed');
  assert.equal(f.calls.cancel, 0);
  await close();
});

test('a changed Cursor authority cannot deliver an affirmative decision to the peer', async t => {
  const f = await controlledRun(t, { handlers: {
    onToolApproval(_input, { requestId }) {
      f.host.authority = 'new revision';
      return { requestId, kind: 'approved' };
    },
  } });
  let reply;
  f.hooks.beforeResult = async (_options, { local }) => {
    reply = await local?.onToolApproval?.(read, { signal: new AbortController().signal });
  };
  await f.execute({ toolApproval: 'host' });
  assert.equal(Object.hasOwn(f.creates[0]!.local!, 'onMcpElicitation'), false);
  assert.deepEqual(reply, { kind: 'rejected', reason: 'Tool request declined.' });
});

// ------------------------------------------------------------------------------------------------
//                Cancellation before and after the native Run exists
// ------------------------------------------------------------------------------------------------

function abortError() {
  return Object.assign(new Error('private-abort'), { code: 'ABORT_ERR', isRetryable: false });
}

test('a pre-aborted Cursor turn cannot enter agent.send', async t => {
  const f = await controlledRun(t);
  const { submit, close } = await f.open({ abortOnCancel: true });
  await assert.rejects(submit({ signal: AbortSignal.abort() }));
  assert.equal(f.sends.length, 0);
  assert.equal((await close()).send, 'refused');
});

for (const check of ['readApproval', 'readAuthority'] as const) for (const stop of ['interrupt', 'abort']) {
  test('Cursor ' + stop + ' during final ' + check + ' prevents admission', { timeout: 5_000 }, async t => {
    const f = await controlledRun(t);
    const { session, submit, close } = await f.open({ abortOnCancel: true, maxSteps: 1 }, request());
    const { interruption } = session;
    assert.equal(interruption.kind, 'supported');
    const caller = new AbortController();
    let stopped: ReturnType<typeof interruption.interruptTurn> | undefined;
    let checks = 0;
    const completed = submit({
      signal: caller.signal,
      onProviderExecutionStarted() {
        // Enter the synchronous consent read inside dispatch, after all earlier source checks.
        f.hooks[check] = () => {
          delete f.hooks[check];
          checks++;
          if (stop === 'abort') caller.abort();
          else stopped = interruption.interruptTurn({ turnId: turn.turnId, reason: 'user_requested' });
        };
      },
    });
    if (stop === 'abort') {
      await assert.rejects(completed, { name: 'AbortError' });
      await setImmediate(); // Catch any listener exception rethrown by Node on the next tick.
    } else {
      const outputs = await completed;
      assert.deepEqual(await stopped, { status: 'canceled' });
      assert.equal(terminalOf(outputs).outcome, 'canceled');
    }
    const receipt = await close();
    assert.equal(checks, 1);
    assert.equal(f.sends.length, 0);
    assert.deepEqual(f.calls, { cancel: 0, stream: 0, wait: 0 });
    assert.equal(receipt.send, 'refused');
    assert.equal(receipt.refusal?.code, 'canceled');
    assert.equal(receipt.refusal?.phase, 'send');
    assert.equal(receipt.terminal, undefined);
    assert.deepEqual(receipt.observations.filter(row => row.kind === 'dispatch' || row.kind === 'uncertain'
      || row.kind === 'sent' && row.destination.startsWith('agent.send.')), []);
  });
}

for (const phase of ['send', 'readers'] as const) {
  test('interrupting Cursor aborts the approved signal once during ' + phase, { timeout: 5_000 }, async t => {
    const f = await controlledRun(t);
    const { session, submit, close } = await f.open({ abortOnCancel: true }, request());
    const started = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    let aborts = 0;
    const interrupted = async () => {
      started.resolve();
      await released.promise;
      throw abortError();
    };
    f.hooks.beforeHandle = async options => {
      assert.ok(options.signal);
      options.signal.addEventListener('abort', () => { aborts++; released.resolve(); });
      if (phase === 'send') await interrupted();
    };
    f.hooks.usage = usage;
    f.hooks.beforeResult = interrupted;
    f.hooks.stream = interrupted;
    const completed = submit();
    try {
      await Promise.race([started.promise, completed.then(() => assert.fail('Missing native send or read'))]);
      assert.equal(session.interruption.kind, 'supported');
      const stopped = await session.interruption.interruptTurn({ turnId: turn.turnId, reason: 'user_requested' });
      assert.equal(stopped.status, 'canceled');
      const outputs = await completed;
      const terminal = terminalOf(outputs);
      assert.equal(terminal.outcome, 'canceled');
      assert.deepEqual(terminal.structuredOutput, { kind: 'unavailable', reason: 'incomplete' });
      assert.doesNotMatch(JSON.stringify(outputs), /private-|ABORT_ERR/u);
      assert.equal(aborts, 1);
      assert.equal(f.sends[0]?.signal?.aborted, true);
      const readers = phase === 'readers' ? 1 : 0;
      assert.deepEqual(f.calls, { wait: readers, stream: readers, cancel: 0 });
      if (readers) assertUsage(outputs);
      // An empty list cannot exclude an SDK-owned late run after send rejected without a handle.
      const receipt = await close(phase === 'send' ? 'owed' : 'confirmed');
      assert.equal(receipt.observations.some(fact => fact.kind === 'uncertain'), phase === 'send');
      assert.equal(receipt.terminal, 'canceled');
    } finally {
      released.resolve();
    }
  });
}

test('an unsolicited Cursor ABORT_ERR is a failure even if the launch enabled a signal', async t => {
  const f = await controlledRun(t);
  f.hooks.beforeResult = async () => { throw abortError(); };
  const { terminal, receipt } = await f.execute({ abortOnCancel: true });
  assert.equal(terminal.outcome, 'failed');
  assert.equal(receipt.terminal, 'failed');
});

test('a departing Cursor reader aborts the send and late executor release failure stays owed', { timeout: 5_000 }, async t => {
  const f = await controlledRun(t);
  const { launch, submit, close } = await f.open({ abortOnCancel: true });
  const reader = new AbortController();
  const waiting = Promise.withResolvers<void>();
  const releasing = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let attempts = 0;
  f.hooks.beforeResult = async ({ signal }) => {
    assert.ok(signal);
    waiting.resolve();
    await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
    throw abortError();
  };
  f.hooks.release = async () => {
    attempts++;
    releasing.resolve();
    await release.promise;
    throw new Error('private-release');
  };
  const completed = submit({ signal: reader.signal });
  try {
    await Promise.race([waiting.promise, completed.then(() => assert.fail('Missing wait'))]);
    reader.abort();
    await assert.rejects(completed, { name: 'AbortError' });
    assert.equal(f.sends[0]!.signal?.aborted, true);
    const closing = close('owed');
    await Promise.race([releasing.promise, closing.then(() => assert.fail('Missing executor release'))]);
    assert.notEqual(launch.receipt().cleanup, 'confirmed');
    release.resolve();
    const receipt = await closing;
    assert.equal(receipt.cleanup, 'owed');
    assert.equal(attempts, 1);
    assert.equal(f.calls.cancel, 0);
  } finally {
    release.resolve();
  }
});
