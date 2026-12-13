// ------------------------------------------------------------------------------------------------
//                confirmation.test.ts - Public contracts backed by the installed local Cursor SDK
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { setImmediate as nextTick, setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createAgentHost } from '@agen-ai/agent-host';
import { parseAgentOperationId, parseAgentOperationInvocationId } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';
import type { ToolCall } from '@cursor/sdk';
import { createCursorProviderDriver } from '../src/node/index.js';
import { collect, definition, events, fakeKey, open, turn } from './support.js';
import { auto, local, tern } from './support/installed.js';

const command = {
  type: 'shell', args: { command: 'printf probe' },
  result: { status: 'success', value: { exitCode: 0, signal: '', stdout: 'probe\n', stderr: '', executionTime: 12 } },
} as const satisfies ToolCall;
const model = { ...tern, parameters: [{ id: 'effort', values: [{ value: 'high' }] }] };

test('public host opens an explicitly chosen model and its initial parameters', async (t) => {
  for (const models of [[model], [auto, model]]) {
    const app = await local(t, async (send) => send({ type: 'text-delta', text: 'configured' }), models);
    const host = await createAgentHost({
      drivers: [createCursorProviderDriver({ credentials: { apiKey: fakeKey }, sdk: app.sdk })], instances: [definition],
    });
    try {
      const input = { instanceId: definition.instanceId, cwd: app.input.workingDirectory };
      if (models.length === 1) await assert.rejects(host.openSession(input), /provider could not open/u);
      const session = await host.openSession({ ...input, configuration: { model: tern.id, 'model-param.effort': 'high' } });
      assert.equal((await session.run('Use initial settings.')).outcome, 'completed');
      assert.deepEqual(app.creations, [{ id: tern.id, params: [{ id: 'effort', value: 'high' }] }]);
      assert.deepEqual(app.sent.map(({ model }) => model), app.creations);
    } finally { await host.dispose(); }
  }
});

test('native mirrored 64 KiB tool starts stay within the buffer with a draining consumer', async (t) => {
  const app = await local(t, async (send) => {
    for (let index = 0; index < 45; index++) {
      const args = { path: `file-${index}`, fileText: 'x'.repeat(64 * 1024) };
      const ids = { callId: `write-${index}`, modelCallId: 'write-model' };
      await send({ type: 'tool-call-started', ...ids, toolCall: { type: 'write', args } });
      await delay(4);
      await send({ type: 'tool-call-completed', ...ids, toolCall: { type: 'write', args,
        result: { status: 'success', value: { path: args.path, linesCreated: 1, fileSize: args.fileText.length } },
      } });
    }
  });
  const session = await app.instance.adapter.createSession(app.input);
  const output = events(await collect(session.startTurn(turn).outputs));
  assert.equal(output.find((event) => event.type === 'turn.completed')?.payload.outcome, 'completed');
  assert.equal(output.filter((event) => event.type === 'item.updated').length, 0);
  assert.deepEqual(output.flatMap((event) => event.type === 'item.completed' && event.payload.itemKind === 'file_change'
    ? event.payload.details?.changes.map(({ path }) => path) ?? [] : []), Array.from({ length: 45 }, (_, index) => `file-${index}`));
});

for (const nativeStatus of ['finished', 'error'] as const) {
  test(`interrupt retains the native ${nativeStatus} receipt before the terminal is read`, async (t) => {
    const app = await local(t, async () => { if (nativeStatus === 'error') throw new Error('native settlement fixture'); });
    const streamEnded = Promise.withResolvers<void>();
    const waitSettled = Promise.withResolvers<void>();
    const native = await app.sdk();
    const { registry, instance } = await open({ sdk: async () => ({ ...native, Agent: {
      ...native.Agent,
      async create(options) {
        const agent = await app.platform.createAgent(options);
        const send = agent.send.bind(agent);
        agent.send = async (...args) => {
          const run = await send(...args);
          const stream = run.stream.bind(run);
          const wait = run.wait.bind(run);
          run.stream = async function* () {
            try { yield* stream(); }
            finally { streamEnded.resolve(); }
          };
          run.wait = async () => {
            try { return await wait(); }
            finally { waitSettled.resolve(); }
          };
          return run;
        };
        return agent;
      },
    } }) });
    t.after(() => registry.dispose());
    const session = await instance.adapter.createSession(app.input);
    const reader = session.startTurn(turn).outputs[Symbol.asyncIterator]();
    assert.equal((await reader.next()).value?.event.type, 'turn.started');
    await Promise.all([streamEnded.promise, waitSettled.promise]);
    await nextTick();
    if (session.interruption.kind !== 'supported') throw new Error('missing interruption');
    const receipt = await session.interruption.interruptTurn({ turnId: turn.turnId, reason: 'user_requested' });
    const output = events(await collect({ [Symbol.asyncIterator]: () => reader }));
    const terminal = output.find((event) => event.type === 'turn.completed')?.payload;
    assert.equal(terminal?.outcome, nativeStatus === 'finished' ? 'completed' : 'failed');
    assert.deepEqual(receipt, nativeStatus === 'finished' ? { status: 'completed' } : { status: 'failed', error: terminal?.error });
    if (nativeStatus === 'error') assert.match(receipt.error?.message ?? '', /native settlement fixture/u);
  });
}

for (const appended of [false, true]) {
  test(`Cursor acknowledgement ${appended ? 'with' : 'without'} an exact append settles steering honestly`, async (t) => {
    const ready = Promise.withResolvers<void>();
    const acknowledged = Promise.withResolvers<string>();
    const finish = Promise.withResolvers<void>();
    const app = await local(t, async (send) => {
      await send({ type: 'user-message-appended',
        userMessage: { type: 'user_message', session_id: 'fixture-session', text: turn.parts[0].text } });
      await send({ type: 'turn-ended' });
      ready.resolve();
      const text = await acknowledged.promise;
      await finish.promise;
      if (!appended) throw new Error('follow-up failed before the append');
      await send({ type: 'user-message-appended', userMessage: { type: 'user_message', session_id: 'fixture-session', text } });
    }, undefined, { async steer(text) { acknowledged.resolve(text); return 'complete_delivered'; } });
    const session = await app.instance.adapter.createSession(app.input);
    const output = collect(session.startTurn(turn).outputs);
    try {
      await ready.promise;
      if (session.steering.kind !== 'supported') throw new Error('missing steering');
      const input = ' Follow the exact native text.\n';
      const receipt = Promise.resolve(session.steering.steerTurn({ turnId: turn.turnId, parts: [{ type: 'text', text: input }] }));
      assert.equal(await acknowledged.promise, input);
      finish.resolve();
      assert.equal((await receipt).status, appended ? 'delivered' : 'delivery_uncertain');
      assert.equal(events(await output).find((event) => event.type === 'turn.completed')?.payload.outcome, appended ? 'completed' : 'failed');
    } finally { finish.resolve(); }
  });
}

test('nested shell observations use stable call references through late and resumed identity', async (t) => {
  const app = await local(t, async (send) => {
    for (const [index, agentId] of ['native-late', 'native-resumed'].entries()) {
      const ids = { callId: `task-${index}`, modelCallId: 'parent-model' };
      const args = { description: 'Child with shell', prompt: 'Run shell.', ...(index ? { resume: agentId } : {}) };
      await send({ type: 'tool-call-started', ...ids, toolCall: { type: 'task', args } });
      await send({ type: 'tool-call-delta', ...ids, taskUpdate: {
        type: 'tool-call-completed', callId: 'nested-shell', modelCallId: 'child-model', toolCall: command,
      } });
      await send({ type: 'tool-call-completed', ...ids, toolCall: {
        type: 'task', args, result: { status: 'success', value: {
          isBackground: false, backgroundReason: 'unspecified', ...(index ? {} : { agentId }),
        } },
      } });
    }
  });
  const session = await app.instance.adapter.createSession(app.input);
  const output = events(await collect(session.startTurn(turn).outputs));
  const items = output.flatMap((event) => event.type === 'item.completed' && event.payload.itemKind === 'command_execution' ? [event] : []);
  assert.deepEqual(items.map((event) => event.providerRefs?.conversationId), [undefined, 'native-resumed']);
  for (const [index, item] of items.entries()) {
    const ref = item.providerRefs?.itemId;
    const node = output.findLast((event) => event.type === 'collaboration.updated' && event.providerRefs?.itemId === ref);
    assert.equal(node?.providerRefs?.conversationId, ['native-late', 'native-resumed'][index]);
    assert.deepEqual(output.flatMap((event) => event.type === 'content.delta' && event.payload.itemId === item.payload.itemId
      ? [[event.providerRefs?.itemId, event.payload.delta]] : []), [[ref, 'probe\n']]);
  }
});

test('native failed summarization produces a failed operation receipt even if the run finishes', async (t) => {
  const app = await local(t, async (send) => send({ type: 'text-delta', text: 'checkpoint' }), undefined, {
    checkpoint: true,
    async summarize(send) {
      await send({ type: 'summary-started' });
      await send({ type: 'summary-completed', failed: true, fallback: true });
    },
  });
  const session = await app.instance.adapter.createSession(app.input);
  await collect(session.startTurn(turn).outputs);
  if (session.operations.kind !== 'supported') throw new Error('missing native operations');
  const output: AgentProviderOutput[] = [];
  const receipt = await session.operations.invokeOperation({
    invocation: { invocationId: parseAgentOperationInvocationId('native-summary'), operationId: parseAgentOperationId('cursor-summarize'),
      expectedRevision: 1, values: [] }, observationTurnId: turn.turnId,
    onOutput(event) { output.push(event); },
  });
  assert.deepEqual(events(output).flatMap((event) => event.type === 'item.completed' && event.payload.itemKind === 'context_compaction'
    ? [event.payload.status] : []), ['failed']);
  assert.deepEqual(events(output).flatMap((event) => event.type === 'runtime.warning' ? [event.payload.code] : []),
    ['cursor_compaction_trimmed']);
  assert.equal(receipt.status, 'failed');
});

test('automatic trimmed compaction appears between the surrounding native text', async (t) => {
  const app = await local(t, async (send) => {
    await send({ type: 'text-delta', text: 'before' });
    await send({ type: 'summary-started' });
    await send({ type: 'summary-completed', failed: true, fallback: true });
    await send({ type: 'text-delta', text: 'after' });
  });
  const session = await app.instance.adapter.createSession(app.input);
  const output = events(await collect(session.startTurn(turn).outputs));
  assert.deepEqual(output.flatMap((event) => event.type === 'runtime.warning' ? [event.payload] : []), [{
    code: 'cursor_compaction_trimmed',
    message: 'Cursor saved a trimmed conversation and may have omitted earlier messages.',
  }]);
  assert.deepEqual(output.flatMap((event) => {
    if (event.type === 'content.delta') return [event.payload.delta];
    if (event.type === 'item.completed' && event.payload.itemKind === 'context_compaction') return [event.payload.summary];
    return [];
  }), ['before', 'Cursor saved a trimmed conversation and may have omitted earlier messages.', 'after']);
});

test('native retry observation is available on a turn and manual compaction', async (t) => {
  const app = await local(t, async (send) => send({ type: 'text-delta', text: 'checkpoint' }), undefined, {
    checkpoint: true,
    async summarize(send) { await send({ type: 'summary-completed' }); },
    connectionStates: [
      { state: 'reconnecting', attempt: 2, trigger: { errorClass: 'RetryableError', stallAborted: true } },
      { state: 'connected' },
    ],
  });
  const session = await app.instance.adapter.createSession(app.input);
  const initial = await collect(session.startTurn(turn).outputs);
  if (session.operations.kind !== 'supported') throw new Error('missing native operations');
  const summary: AgentProviderOutput[] = [];
  await session.operations.invokeOperation({
    invocation: { invocationId: parseAgentOperationInvocationId('retrying-summary'), operationId: parseAgentOperationId('cursor-summarize'),
      expectedRevision: 1, values: [] }, observationTurnId: turn.turnId,
    onOutput(value) { summary.push(value); },
  });
  for (const output of [initial, summary]) {
    assert.deepEqual(events(output).flatMap((event) => event.type === 'runtime.retrying' ? [event.payload] : []), [{
      owner: 'provider', attempt: 2,
      error: { category: 'transport', code: 'cursor_transport_retry', message: 'Cursor is retrying after its transport stalled.',
        recovery: { kind: 'retry' }, context: { component: 'transport', status: 'RetryableError' } },
    }]);
  }
});

test('completion-only native field projects once before start and completion publication', async (t) => {
  const calls: string[] = [];
  const app = await local(t, async (send) => send({
    type: 'tool-call-completed', callId: 'shell', modelCallId: 'model', toolCall: command,
  }));
  const host = await createAgentHost({
    instances: [definition],
    drivers: [createCursorProviderDriver({ credentials: { apiKey: fakeKey }, sdk: app.sdk,
      displayPolicy(text, context) {
        if (context.field !== 'command.command') return text;
        calls.push(text);
        return `projection-${calls.length}`;
      },
    })],
  });
  try {
    const session = await host.openSession({ instanceId: definition.instanceId, cwd: app.input.workingDirectory });
    const shown: (string | undefined)[] = [];
    await session.run('Run native shell.', { onEvent(event) {
      if ((event.type === 'item.started' || event.type === 'item.completed') && event.payload.itemKind === 'command_execution') {
        shown.push(event.payload.details?.commandSummary);
      }
    } });
    assert.deepEqual(shown, ['projection-1', 'projection-1']);
    assert.deepEqual(calls, ['printf probe']);
  } finally { await host.dispose(); }
});
