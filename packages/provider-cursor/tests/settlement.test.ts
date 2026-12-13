// ------------------------------------------------------------------------------------------------
//                settlement.test.ts - Local SDK ownership and publication under interleaved input
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { setImmediate as nextTick } from 'node:timers/promises';
import test from 'node:test';
import { parseAgentOperationId, parseAgentOperationInvocationId, parseAgentTurnId } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';
import type { InteractionUpdate, ToolCall } from '@cursor/sdk';
import { cursorShellSource } from '../src/node/shellOutput.js';
import { collect, events, turn } from './support.js';
import { local } from './support/installed.js';
import { installedCursorRelease } from './support/releaseRecords.js';

const limits = { timeout: 10_000 };
const nextTurn = { ...turn, turnId: parseAgentTurnId('turn:next') };
const task = { callId: 'child-task', modelCallId: 'root-model' };
const childArgs = { description: 'Inspect child', prompt: 'Inspect the fixture.' };
const childId = 'native-child';
const child = (isBackground: boolean) => ({
  type: 'task', args: childArgs,
  result: { status: 'success', value: { agentId: childId, isBackground, backgroundReason: 'unspecified' } },
}) as const satisfies ToolCall;
const append = (text: string) => ({
  type: 'user-message-appended', userMessage: { type: 'user_message', session_id: 'fixture', text },
}) as const satisfies InteractionUpdate;

for (const owner of ['session', 'registry'] as const) {
  test(`${owner} close releases a lease acquired by an entered send`, limits, async (t) => {
    const app = await local(t, async (send) => send({ type: 'text-delta', text: 'released after acquisition' }));
    const session = await app.instance.adapter.createSession(app.input);
    const resolveModel = app.platform.resolveLocalModelSelection.bind(app.platform);
    const acquire = app.platform.acquireLocalExecutor.bind(app.platform);
    const entered = Promise.withResolvers<void>();
    const continueSend = Promise.withResolvers<void>();
    let leased = 0;
    let released = 0;
    app.platform.resolveLocalModelSelection = async (...args) => {
      entered.resolve();
      await continueSend.promise;
      return resolveModel(...args);
    };
    app.platform.acquireLocalExecutor = async (...args) => {
      leased++;
      const lease = await acquire(...args);
      return { ...lease, async release() { released++; await lease.release(); } };
    };
    const output = collect(session.startTurn(turn).outputs).catch((cause: unknown) => {
      assert(cause instanceof DOMException && cause.name === 'AbortError');
    });
    await entered.promise;
    const close = owner === 'session' ? session.close({ reason: 'other' }) : app.registry.dispose();
    await nextTick();
    continueSend.resolve();
    await Promise.all([close, output]);
    assert.deepEqual([leased, released], [1, 1]);
  });
}

test('interrupt preserves the persisted native startup failure before a Run is returned', limits, async (t) => {
  const app = await local(t, async () => {});
  const entered = Promise.withResolvers<void>();
  const fail = Promise.withResolvers<void>();
  app.platform.acquireLocalExecutor = async () => {
    entered.resolve();
    await fail.promise;
    throw new Error('offline executor acquisition failed');
  };
  const session = await app.instance.adapter.createSession(app.input);
  const output = collect(session.startTurn(turn).outputs);
  await entered.promise;
  if (session.interruption.kind !== 'supported') throw new Error('missing interruption');
  const interrupt = session.interruption.interruptTurn({ turnId: turn.turnId, reason: 'user_requested' });
  fail.resolve();
  const receipt = await interrupt;
  const terminal = events(await output).find((event) => event.type === 'turn.completed')?.payload;
  const { items } = await app.platform.listRuns(session.binding.conversationId, { runtime: 'local' });
  assert.deepEqual(items.map(({ status }) => status), ['error']);
  assert.equal(receipt.status, 'failed');
  assert.match(receipt.error?.message ?? '', /offline executor acquisition failed/u);
  assert.deepEqual([terminal?.outcome, terminal?.error], ['failed', receipt.error]);
});

for (const consumed of [false, true]) {
  test(`identical original input ${consumed ? 'and follow-up append' : 'alone'} settle steering by append order`, limits, async (t) => {
    const ready = Promise.withResolvers<void>();
    const queued = Promise.withResolvers<string>();
    const input = turn.parts[0].text;
    const app = await local(t, async (send) => {
      ready.resolve();
      await queued.promise;
      await send(append(input));
      await send({ type: 'turn-ended' });
      if (!consumed) throw new Error('follow-up failed before insertion');
      await send(append(input));
    }, undefined, { async steer(text) { queued.resolve(text); return 'complete_delivered'; } });
    const session = await app.instance.adapter.createSession(app.input);
    const output = collect(session.startTurn(turn).outputs);
    await ready.promise;
    if (session.steering.kind !== 'supported') throw new Error('missing steering');
    const receipt = session.steering.steerTurn({ turnId: turn.turnId, parts: [{ type: 'text', text: input }] });
    assert.equal(await queued.promise, input);
    assert.equal((await receipt).status, consumed ? 'delivered' : 'delivery_uncertain');
    assert.equal(events(await output).find((event) => event.type === 'turn.completed')?.payload.outcome,
      consumed ? 'completed' : 'failed');
  });
}

for (const interrupted of [false, true]) {
  test(`a preceding background child stays waiting when the next turn ${interrupted ? 'is interrupted' : 'fails'}`, limits, async (t) => {
    let sequence = 0;
    const nextEntered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const app = await local(t, async (send) => {
      if (sequence++ === 0) {
        await send({ ...task, type: 'tool-call-started', toolCall: child(true) });
        await send({ ...task, type: 'tool-call-completed', toolCall: child(true) });
      } else {
        nextEntered.resolve();
        await finish.promise;
        if (!interrupted) throw new Error('unrelated native failure');
      }
    });
    const session = await app.instance.adapter.createSession(app.input);
    const first = events(await collect(session.startTurn(turn).outputs));
    const waiting = first.filter((event) => event.type === 'collaboration.updated').at(-1);
    assert.equal(waiting?.payload.node.status, 'waiting');
    const second = collect(session.startTurn(nextTurn).outputs);
    await nextEntered.promise;
    if (interrupted) {
      if (session.interruption.kind !== 'supported') throw new Error('missing interruption');
      const receipt = session.interruption.interruptTurn({ turnId: nextTurn.turnId, reason: 'user_requested' });
      await nextTick();
      finish.resolve();
      assert.equal((await receipt).status, 'canceled');
    } else finish.resolve();
    const output = events(await second);
    assert.equal(output.find((event) => event.type === 'turn.completed')?.payload.outcome, interrupted ? 'canceled' : 'failed');
    assert.deepEqual(output.filter((event) => event.type === 'collaboration.updated'), []);
    assert(waiting);
    if (session.collaboration.kind !== 'supported') throw new Error('missing collaboration');
    assert.equal((await session.collaboration.controlCollaboration({
      control: { action: 'inspect', collaborationId: waiting.payload.node.collaborationId },
    })).status, 'waiting');
  });
}

for (const late of [false, true]) {
  test(`child read and progress retain order and ${late ? 'late' : 'known'} attribution`, limits, async (t) => {
    const app = await local(t, async (send) => {
      await send({ ...task, type: 'tool-call-started', toolCall: { type: 'task', args: { ...childArgs, ...(late ? {} : { resume: childId }) } } });
      await send({ ...task, type: 'tool-call-delta', taskUpdate: {
        type: 'tool-call-completed', callId: 'child-read', modelCallId: 'child-model',
        toolCall: { type: 'read', args: { path: 'src/child.ts' }, result: { status: 'success', value: { content: '', totalLines: 0, fileSize: 0 } } },
      } });
      await send({ ...task, type: 'tool-call-delta', taskUpdate: { type: 'text-delta', text: 'Child progress.' } });
      await send({ ...task, type: 'tool-call-completed', toolCall: child(false) });
    });
    const session = await app.instance.adapter.createSession(app.input);
    const output = events(await collect(session.startTurn(turn).outputs));
    const observedChild = output.findLast((event) => event.type === 'collaboration.updated');
    const childRef = observedChild?.providerRefs?.itemId;
    assert(childRef);
    assert.deepEqual(output.flatMap((event) => {
      if (event.type === 'item.completed' && event.payload.itemKind === 'dynamic_tool_call') {
        return [[event.payload.details?.actionSummary, event.providerRefs?.itemId]];
      }
      if (event.type === 'collaboration.updated' && event.payload.node.status === 'running' && event.payload.node.progress && event.providerRefs?.conversationId === (late ? undefined : childId)) {
        return [[event.payload.node.progress, event.providerRefs?.itemId]];
      }
      return [];
    }), [['src/child.ts', childRef], ['Child progress.', childRef]]);
    assert.equal(observedChild?.providerRefs?.conversationId, childId);
  });
}

test('child to-do replacements and clears leave the root plan intact', limits, async (t) => {
  const app = await local(t, async (send) => {
    const todo = (callId: string, values: string[]) => ({
      type: 'tool-call-completed', callId, modelCallId: 'plan-model',
      toolCall: { type: 'updateTodos', args: { todos: values.map((content) => ({ content, status: 'pending' })) } },
    }) as const satisfies InteractionUpdate;
    await send(todo('root', ['Root step']));
    await send({ ...task, type: 'tool-call-started', toolCall: { type: 'task', args: { ...childArgs, resume: childId } } });
    await send({ ...task, type: 'tool-call-delta', taskUpdate: todo('child-update', ['Child step']) });
    await send({ ...task, type: 'tool-call-delta', taskUpdate: todo('child-clear', []) });
    await send({ ...task, type: 'tool-call-completed', toolCall: child(false) });
    const unreported = { ...task, callId: 'unreported-child' };
    await send({ ...unreported, type: 'tool-call-started', toolCall: { type: 'task', args: childArgs } });
    await send({ ...unreported, type: 'tool-call-delta', taskUpdate: todo('unreported-clear', []) });
    await send({ ...unreported, type: 'tool-call-completed', toolCall: {
      type: 'task', args: childArgs, result: { status: 'success', value: { isBackground: false, backgroundReason: 'unspecified' } },
    } });
  });
  const session = await app.instance.adapter.createSession(app.input);
  const output = events(await collect(session.startTurn(turn).outputs));
  const plans = output.filter((event) => event.type === 'turn.plan.updated');
  const delegates = output.filter((event) => event.type === 'collaboration.updated');
  const known = delegates.find((event) => event.providerRefs?.conversationId === childId)?.providerRefs?.itemId;
  const unreported = delegates.find((event) => event.providerRefs?.conversationId === undefined)?.providerRefs?.itemId;
  assert(known && unreported && known !== unreported);
  assert.equal(known, task.callId);
  assert.equal(unreported, 'unreported-child');
  assert.deepEqual(plans.map((event) => [event.providerRefs?.itemId, event.providerRefs?.conversationId, event.payload.steps.map(({ text }) => text)]),
    [[undefined, undefined, ['Root step']], [known, childId, ['Child step']], [known, childId, []], [unreported, undefined, []]]);
});

test('the installed ordered stream publishes a provisional read start before intervening assistant text', limits, async (t) => {
  const app = await local(t, async (send) => {
    const ids = { callId: 'future-read', modelCallId: 'model' };
    const read = { type: 'read', args: { path: 'src/future.ts' } } satisfies ToolCall;
    const future = { ...read };
    Reflect.set(future, 'type', 'future_read');
    await send({ ...ids, type: 'tool-call-started', toolCall: future });
    await send({ type: 'text-delta', text: 'Intervening text.' });
    await send({ ...ids, type: 'tool-call-completed', toolCall: read });
  });
  const session = await app.instance.adapter.createSession(app.input);
  const output = events(await collect(session.startTurn(turn).outputs));
  const start = output.find((event) => event.type === 'item.started');
  assert(start?.type === 'item.started');
  assert.equal(start.payload.itemKind, 'unknown');
  assert.equal(start.payload.summary, 'src/future.ts');
  const text = output.findIndex((event) => event.type === 'content.delta' && event.payload.delta === 'Intervening text.');
  const completion = output.find((event) => event.type === 'item.completed' && event.payload.itemId === start.payload.itemId);
  assert(completion?.type === 'item.completed' && completion.payload.itemKind === 'dynamic_tool_call');
  assert(output.indexOf(start) < text && text < output.indexOf(completion));
  assert.equal(completion.payload.details?.actionSummary, 'src/future.ts');
});

test('shell completion retains unseen stdout, stderr and the external working directory', limits, async (t) => {
  const app = await local(t, async (send) => {
    const ids = { callId: 'shell', modelCallId: 'model' };
    const args = { command: 'printf fixture', workingDirectory: '/tmp' };
    // The streamed output comes from the installed release's own source.
    const streamed = (channel: 'stdout' | 'stderr', data: string) => cursorShellSource(installedCursorRelease()) === 'callback'
      ? { type: 'shell-output-delta', event: { case: channel, value: { data } } }
      : { ...ids, type: 'shell-tool-call-delta', stream: channel, content: data };
    await send({ ...ids, type: 'tool-call-started', toolCall: { type: 'shell', args } });
    await send(streamed('stdout', 'out\n') as never);
    await send(streamed('stderr', 'first error\n') as never);
    await send({ ...ids, type: 'tool-call-completed', toolCall: {
      type: 'shell', args, result: { status: 'success',
        value: { stdout: 'out\nmore\n', stderr: 'first error\nsecond error\n', exitCode: 0, executionTime: 2, signal: '' } },
    } });
  });
  const session = await app.instance.adapter.createSession(app.input);
  const output = events(await collect(session.startTurn(turn).outputs));
  assert.equal(output.flatMap((event) => event.type === 'content.delta' ? [event.payload.delta] : []).join(''),
    'out\nfirst error\nmore\nsecond error\n');
  const shell = output.find((event) => event.type === 'item.completed' && event.payload.itemKind === 'command_execution');
  assert.equal(shell?.type === 'item.completed' && shell.payload.summary, '/tmp');
});

for (const failed of [false, true]) {
  test(`manual compaction ${failed ? 'returns its native failure' : 'retains the exact summary text'}`, limits, async (t) => {
    const raw = '\n  # Retained summary\n\n';
    const app = await local(t, async (send) => send({ type: 'text-delta', text: 'checkpoint' }), undefined, {
      checkpoint: true,
      async summarize(send) {
        await send({ type: 'summary-started' });
        if (failed) throw new Error('native summary transport failure');
        await send({ type: 'summary', summary: raw });
        await send({ type: 'summary-completed' });
      },
    });
    const session = await app.instance.adapter.createSession(app.input);
    await collect(session.startTurn(turn).outputs);
    if (session.operations.kind !== 'supported') throw new Error('missing native operations');
    const output: AgentProviderOutput[] = [];
    const receipt = await session.operations.invokeOperation({
      invocation: { invocationId: parseAgentOperationInvocationId('summary-test'), operationId: parseAgentOperationId('cursor-summarize'),
        expectedRevision: 1, values: [] }, observationTurnId: turn.turnId,
      onOutput(event) { output.push(event); },
    });
    const observed = events(output);
    if (failed) {
      assert.equal(receipt.status, 'failed');
      const failure = observed.find((event) => event.type === 'runtime.error')?.payload.error;
      assert.match(failure?.message ?? '', /native summary transport failure/u);
      assert.deepEqual('error' in receipt && receipt.error, failure);
    } else {
      assert.equal(receipt.status, 'completed');
      const item = observed.find((event) => event.type === 'item.completed' && event.payload.itemKind === 'context_compaction');
      assert.equal(item?.type === 'item.completed' && item.payload.summary, raw);
    }
  });
}
