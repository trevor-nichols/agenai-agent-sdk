// ------------------------------------------------------------------------------------------------
//                teardown.test.ts - Public observation order and pending native state
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { parseAgentTurnId } from '@agen-ai/agent-protocol';
import type { InteractionUpdate, SendOptions } from '@cursor/sdk';
import { createScriptedCursorSdk, loadCursorFixture, type CursorSdkFixtureRow } from '../src/testing/index.js';
import { collect, events, fakeKey, open, sessionInput, turn } from './support.js';
import { routes, withCredentialRoute } from './support/credentialRoutes.js';
import { local } from './support/installed.js';

test('paid child reasoning appears live before its read and is extended in the same item', async () => {
  const fixture = await loadCursorFixture();
  const sdk = createScriptedCursorSdk(fixture);
  const { registry, instance } = await open({ sdk: async () => sdk });
  try {
    const session = await instance.adapter.createSession(sessionInput);
    const output = events(await collect(session.startTurn(turn).outputs));
    const child = output.find((event) => event.type === 'collaboration.updated')?.providerRefs?.conversationId;
    assert(child);
    const transcript = output.filter(({ providerRefs }) => providerRefs?.conversationId === child);
    const before = transcript.findIndex((event) => event.type === 'content.delta' && event.payload.delta === 'The');
    const read = transcript.findIndex((event) => event.type === 'item.started' && event.payload.itemKind === 'dynamic_tool_call');
    assert(before >= 0 && read > before, 'child reasoning is visible before the native read');
    const first = transcript[before];
    assert(first?.type === 'content.delta');
    const itemId = first.payload.itemId;
    const frames = transcript.map((event) => {
      if (event.type === 'item.started' || event.type === 'item.updated' || event.type === 'item.completed') {
        return [event.type, event.payload.itemKind];
      }
      if (event.type === 'content.delta') return [event.payload.itemId === itemId ? 'first step' : 'other step', event.payload.delta];
      return [event.type];
    });
    assert.deepEqual(frames, [
      ['collaboration.updated'],
      ['item.started', 'reasoning'], ['first step', 'The'], ['collaboration.updated'],
      ['item.started', 'dynamic_tool_call'], ['item.completed', 'dynamic_tool_call'],
      ['item.started', 'assistant_message'], ['other step', '**'], ['collaboration.updated'],
      ['other step', 'green'], ['collaboration.updated'], ['other step', '**'], ['collaboration.updated'],
      ['first step', ' user wants me to read input.txt from the workspace and report its color.'],
      ['item.started', 'reasoning'], ['other step', 'The input.txt contains "green".'], ['collaboration.updated'],
      ['item.completed', 'reasoning'], ['item.completed', 'reasoning'],
      ['item.completed', 'assistant_message'], ['collaboration.updated'],
    ]);
  } finally { await registry.dispose(); }
});

test('the paid Task snapshot publishes new child steps before the following root text', async () => {
  const sdk = createScriptedCursorSdk(await loadCursorFixture());
  const { registry, instance } = await open({ sdk: async () => sdk });
  try {
    const session = await instance.adapter.createSession(sessionInput);
    const output = events(await collect(session.startTurn(turn).outputs));
    const lastChildStep = output.findIndex((event) => event.type === 'content.delta' &&
      event.payload.streamKind === 'reasoning_text' && event.payload.delta === 'The input.txt contains "green".');
    const nextRootText = output.findIndex((event, index) => index > 0 && event.type === 'content.delta' &&
      event.payload.streamKind === 'assistant_text' && !event.providerRefs?.conversationId &&
      output.slice(0, index).some((earlier) => earlier.type === 'collaboration.updated'));
    assert(lastChildStep >= 0 && nextRootText > lastChildStep, 'the terminal snapshot precedes the next root assistant chunk');
  } finally { await registry.dispose(); }
});

const task = { callId: 'cut-child', modelCallId: 'model' };
const taskArgs = { description: 'Read', prompt: 'Read', agentId: 'native-cut-child' };

test('background handoff keeps the preceding reasoning hold until session close', async () => {
  const fixture = await loadCursorFixture();
  const rows = [
    { source: 'delta', payload: { ...task, type: 'tool-call-started', toolCall: { type: 'task', args: taskArgs } } },
    { source: 'delta', payload: { ...task, type: 'tool-call-delta', taskUpdate: { type: 'thinking-delta', text: 'The' } } },
    { source: 'delta', payload: { ...task, type: 'tool-call-completed', toolCall: { type: 'task', args: taskArgs, result: {
      status: 'success', value: { agentId: taskArgs.agentId, isBackground: true, backgroundReason: 'agentRequest' },
    } } } },
  ] satisfies CursorSdkFixtureRow[];
  const sdk = createScriptedCursorSdk({ ...fixture, rows });
  const displayed: string[] = [];
  const { registry, instance } = await open({ sdk: async () => sdk, extraSecretValues: ['e-fixture-prefix-only'],
    displayPolicy(text, context) { if (context.field === 'task.progress') displayed.push(text); return text; },
  });
  try {
    const session = await instance.adapter.createSession(sessionInput);
    const output = events(await collect(session.startTurn(turn).outputs));
    const text = output.flatMap((event) => event.type === 'content.delta' && event.providerRefs?.conversationId === taskArgs.agentId
      ? [event.payload.delta] : []).join('');
    assert.equal(text, 'Th');
    assert.deepEqual(displayed, ['Th']);
    await session.close({ reason: 'other' });
    assert.deepEqual(displayed, ['Th', 'e']);
  } finally { await registry.dispose(); }
});

const shell = { callId: 'cut-shell', modelCallId: 'model' };
const shellArgs = { command: 'printf fixture' };
const shellStart = { ...shell, type: 'tool-call-started', toolCall: { type: 'shell', args: shellArgs } } satisfies InteractionUpdate;

test('canceled shell flushes held stderr and stdout in the observed order', async () => {
  const fixture = await loadCursorFixture('cancel');
  const rows = [
    { source: 'delta', payload: shellStart },
    { source: 'delta', payload: { type: 'shell-output-delta', event: { case: 'stderr', value: { data: 'B' } } } },
    { source: 'delta', payload: { type: 'shell-output-delta', event: { case: 'stdout', value: { data: 'The' } } } },
  ] satisfies CursorSdkFixtureRow[];
  const sdk = createScriptedCursorSdk({ ...fixture, rows });
  const { registry, instance } = await open({ sdk: async () => sdk, extraSecretValues: ['e-fixture-prefix-only'] });
  try {
    const session = await instance.adapter.createSession(sessionInput);
    const output = events(await collect(session.startTurn(turn).outputs));
    const observed = output.flatMap((event) => event.type === 'content.delta' && event.payload.streamKind === 'command_output'
      ? [event.payload.delta] : []).join('');
    assert.equal(observed, 'BThe');
    const item = output.find((event) => event.type === 'item.completed' && event.payload.itemKind === 'command_execution');
    assert(item?.type === 'item.completed');
    assert.equal(item.payload.status, 'canceled');
  } finally { await registry.dispose(); }
});

test('undeclared shell payloads report their paths without publishing their values', async () => {
  const fixture = await loadCursorFixture();
  const unsupported = 'not-native-shell-observation';
  const rows = [
    { source: 'delta', payload: shellStart },
    { source: 'delta', payload: { type: 'shell-output-delta', event: { delta: unsupported } } },
    { source: 'message', payload: { type: 'tool_call', name: 'shell', status: 'running', call_id: shell.callId,
      agent_id: fixture.agentId, run_id: fixture.result.id, args: shellArgs,
      result: { status: 'success', value: { output: unsupported, stderr: '', stdout: '', signal: '', executionTime: 0, exitCode: 0 } },
    } },
    { source: 'delta', payload: { type: 'shell-output-delta', event: { case: 'stderr', value: { data: 'native' } } } },
    { source: 'delta', payload: { type: 'shell-output-delta', event: { delta: unsupported } } },
  ] satisfies CursorSdkFixtureRow[];
  const sdk = createScriptedCursorSdk({ ...fixture, rows, result: { id: fixture.result.id, status: 'finished' } });
  const warnings: { reasonCode: string; fieldPath?: string }[] = [];
  const { registry, instance } = await open({ sdk: async () => sdk, onDiagnostic: ({ reasonCode, fieldPath }) => {
    warnings.push({ reasonCode, ...(fieldPath === undefined ? {} : { fieldPath }) });
  } });
  try {
    const session = await instance.adapter.createSession(sessionInput);
    const output = events(await collect(session.startTurn(turn).outputs));
    const text = output.flatMap((event) => event.type === 'content.delta' && event.payload.streamKind === 'command_output'
      ? [event.payload.delta] : []).join('');
    assert.equal(text, 'native');
    // Two deltas carry an undeclared shell shape; the diagnosis is reported once.
    assert.equal(warnings.filter(({ reasonCode }) => reasonCode === 'cursor_shell_field_unknown').length, 1);
    assert.deepEqual(warnings.flatMap(({ fieldPath }) => fieldPath ? [fieldPath] : []), ['stream.result.value.output']);
    assert(!JSON.stringify([output, warnings]).includes(unsupported));
  } finally { await registry.dispose(); }
});

test('SDK exit details survive an executor failure without a tool completion', async (t) => {
  const app = await local(t, async (send) => {
    await send(shellStart);
    await send({ type: 'shell-output-delta', event: { case: 'exit', value: {
      code: 7, cwd: `${app.input.workingDirectory}/subdir`, localExecutionTimeMs: 47,
    } } });
    throw new Error('offline executor failed after exit');
  });
  const session = await app.instance.adapter.createSession(app.input);
  const output = events(await collect(session.startTurn(turn).outputs));
  const item = output.find((event) => event.type === 'item.completed' && event.payload.itemKind === 'command_execution');
  assert(item?.type === 'item.completed' && item.payload.itemKind === 'command_execution');
  assert.equal(item.payload.status, 'failed');
  assert.deepEqual(item.payload.details, { commandSummary: shellArgs.command, workingPath: 'subdir', exitCode: 7, durationMs: 47 });
});

for (const ordered of [false, true]) for (const boundary of ['background', 'unknown'] as const) {
  test(`the ${boundary} snapshot keeps the hold in its native child step (${ordered ? 'ordered' : 'direct'})`, async () => {
    const fixture = await loadCursorFixture();
    let cases = 0;
    for (let split = 1; split < fakeKey.length; split++) for (const terminal of [false, true]) {
      const prefix = 'Result: ' + fakeKey.slice(0, split);
      const whole = 'Result: ' + fakeKey + ' done';
      function snapshot(text: string, background: boolean, nativeStatus: string): CursorSdkFixtureRow {
        return { source: 'message' as const, payload: { type: 'tool_call', name: 'task', status: 'completed', call_id: task.callId,
          agent_id: fixture.agentId, run_id: fixture.result.id, args: taskArgs,
          result: { status: nativeStatus, value: { agentId: taskArgs.agentId, isBackground: background,
            backgroundReason: background ? 'agentRequest' : 'unspecified',
            conversationSteps: [{ assistantMessage: { text } }],
          } },
        } };
      }
      const rows = [
        { source: 'delta', payload: { ...task, type: 'tool-call-started', toolCall: { type: 'task', args: taskArgs } } },
        { source: 'delta', payload: { ...task, type: 'tool-call-delta', taskUpdate: { type: 'text-delta', text: prefix } } },
        snapshot(prefix, boundary === 'background', boundary === 'unknown' ? 'future_task_result' : 'success'),
        ...(terminal ? [snapshot(whole, false, 'success')] : []),
      ] satisfies CursorSdkFixtureRow[];
      const run = (route: typeof routes[number] | 'none') => {
        const sdk = createScriptedCursorSdk({ ...fixture, rows, recordedStream: false,
          result: { id: fixture.result.id, status: 'finished' } }, { ordered });
        return withCredentialRoute(route, sdk, async ({ instance }) => {
          const session = await instance.adapter.createSession(sessionInput);
          const output = events(await collect(session.startTurn(turn).outputs));
          const own = output.filter(({ providerRefs }) => providerRefs?.conversationId === taskArgs.agentId);
          const deltas = own.flatMap((event) => event.type === 'content.delta' ? [event.payload] : []);
          const closed = own.flatMap((event) => event.type === 'item.completed' && event.payload.itemKind === 'assistant_message'
            ? [event.payload.itemId] : []);
          assert.equal(closed.length, 1);
          assert(deltas.every(({ itemId }) => itemId === closed[0]));
          assert.deepEqual(sdk.calls.wire, rows);
          return deltas.map(({ delta }) => delta).join('');
        });
      };
      assert.equal(await run('none'), terminal ? whole : prefix);
      for (const route of routes) {
        const observed = terminal ? 'Result: [REDACTED] done' : boundary === 'background' ? 'Result: '
          : split * 2 >= fakeKey.length ? 'Result: [REDACTED]' : prefix;
        assert.equal(await run(route), observed, `${route}, split ${split}`);
        cases++;
      }
    }
    assert.equal(cases, (fakeKey.length - 1) * 2 * routes.length);
  });
}

test('a late mirror diagnoses an additive shell field after the command closes', async () => {
  const fixture = await loadCursorFixture();
  const result = { status: 'success', value: { stdout: 'native\n', stderr: '', signal: '', executionTime: 1, exitCode: 0 } };
  const completed = { source: 'message', payload: { type: 'tool_call', name: 'shell', status: 'completed',
    call_id: shell.callId, agent_id: fixture.agentId, run_id: fixture.result.id, args: shellArgs, result,
  } } as const satisfies CursorSdkFixtureRow;
  const rows = [
    { source: 'delta', payload: shellStart },
    { source: 'message', payload: { ...completed.payload, status: 'running', result: undefined } },
    { source: 'delta', payload: { ...shell, type: 'tool-call-completed', toolCall: { type: 'shell', args: shellArgs,
      result: { ...result, status: 'success' },
    } } },
    completed,
    { source: 'message', payload: { ...completed.payload, result: { ...result, value: { ...result.value, output: 'future-only' } } } },
    { source: 'message', payload: { ...completed.payload, result: { ...result, value: { ...result.value, duration_future: 9 } } } },
  ] satisfies CursorSdkFixtureRow[];
  const sdk = createScriptedCursorSdk({ ...fixture, rows, recordedStream: true }, { ordered: true });
  const paths: string[] = [];
  const { registry, instance } = await open({ sdk: async () => sdk, onDiagnostic: ({ reasonCode, fieldPath }) => {
    if (reasonCode === 'cursor_native_field_unknown' && fieldPath) paths.push(fieldPath);
  } });
  try {
    const session = await instance.adapter.createSession(sessionInput);
    const output = events(await collect(session.startTurn(turn).outputs));
    assert.equal(output.flatMap((event) => event.type === 'content.delta' && event.payload.streamKind === 'command_output'
      ? [event.payload.delta] : []).join(''), 'native\n');
    assert.equal(output.filter((event) => event.type === 'item.completed' && event.payload.itemKind === 'command_execution').length, 1);
    assert.deepEqual(paths, ['stream.result.value.output', 'stream.result.value.duration_future']);
  } finally { await registry.dispose(); }
});

for (const exit of ['next turn', 'idle close'] as const) {
  test(`filtered late observations still diagnose unknown fields at ${exit}`, async () => {
    const fixture = await loadCursorFixture();
    const sdk = createScriptedCursorSdk({ ...fixture, rows: [] });
    let previous: SendOptions['onDelta'];
    const paths: string[] = [];
    const { registry, instance } = await open({ settingSources: [], sdk: async () => ({ ...sdk, Agent: {
      ...sdk.Agent, async create(options) {
        const agent = await sdk.Agent.create(options);
        return { ...agent, async send(message, callbacks) {
          previous ??= callbacks?.onDelta;
          return agent.send(message, callbacks);
        } };
      },
    } }), onDiagnostic: ({ reasonCode, fieldPath }) => {
      if (reasonCode === 'cursor_native_field_unknown' && fieldPath) paths.push(fieldPath);
    } });
    try {
      const session = await instance.adapter.createSession(sessionInput);
      await collect(session.startTurn(turn).outputs);
      const update = { type: 'text-delta' as const, text: 'unrelated old turn', fixtureFutureField: 'unpublished' };
      const envelope = { update, fixtureEnvelopeField: 'unpublished' };
      assert(previous);
      await previous(envelope);
      if (exit === 'idle close') await session.close({ reason: 'shutdown' });
      else {
        const outputs = events(await collect(session.startTurn({ ...turn, turnId: parseAgentTurnId('turn:late-diagnostic') }).outputs));
        assert(!outputs.some((event) => event.type === 'content.delta' && event.payload.delta.includes(update.text)));
        assert.equal(outputs.findLast((event) => event.type === 'turn.completed')?.payload.outcome, 'completed');
      }
      assert.deepEqual(paths, ['delta.update.fixtureFutureField', 'delta.fixtureEnvelopeField']);
    } finally { await registry.dispose(); }
  });
}
