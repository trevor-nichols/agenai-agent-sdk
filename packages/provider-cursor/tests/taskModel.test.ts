// ------------------------------------------------------------------------------------------------
//                taskModel.test.ts - Enumerate the native Task identity and outcome model
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { capturedNested } from '../src/testing/fixtures/liveCursor142.js';
import { agentId, callback, connectionSources, exits, ids, nestedAgent, observationsAt, sources, taskCall,
  type Source } from './support/taskModel.js';
import { taskReplay } from './support/taskReplay.js';

test('the Task oracle alphabet covers every census shape and phase', () => {
  // Bind the alphabet to the wire discriminants and evidence in the
  // census. Several shapes are declared or additive, with no paid row.
  const delta = (type: string, fields = {}) => ({ source: 'callback', value: { type, ...fields } });
  const stream = (type: string, fields = {}) => ({ source: 'stream', value: { type, ...fields } });
  const task = (type: string, fields = {}) => delta(type, { callId: ids.callId, toolCall: { type: 'task', ...fields } });
  const mirror = (status: string, fields = {}) => stream('tool_call', { call_id: ids.callId, name: 'task', status, ...fields });
  const agent = (status: string, text: string) => stream('task', { agent_id: agentId, status, text });
  const nested = (type: string, fields = {}) => delta('tool-call-delta', { taskUpdate: { type, toolCall: { type: 'task', ...fields } } });
  const nestedWire = (result: unknown) => delta('partial-tool-call', { toolCall: { type: 'task', result: {
    status: 'success', value: { conversationSteps: [{ toolCall: { taskToolCall: { args: { agentId: nestedAgent }, result } } }] },
  } } });
  const success = (fields: object) => ({ result: { status: 'success', value: fields } });
  const thinking = (text: string) => ({ thinkingMessage: { text } });
  const error = { result: { status: 'error', error: { message: 'native Task failure' } } };
  const census = {
    'call text': [delta('tool-call-delta', { callId: ids.callId, taskUpdate: { type: 'text-delta', text: 'C0 ' } })],
    'agent text': [agent('running', 'A0 ')],
    'start args': [task('tool-call-started', { args: { agentId } })],
    'resume args': [task('partial-tool-call', { args: { resume: agentId } })],
    'mirror args': [mirror('running', { args: { agentId }, result: undefined })],
    'assistant invocation': [stream('assistant', { message: { content: [
      { type: 'tool_use', id: ids.callId, name: 'task', input: { agentId } },
    ] } })],
    'Task with undeclared call link': [stream('task', { agent_id: agentId, call_id: ids.callId, status: 'running' })],
    'running snapshot': [task('partial-tool-call', success({ conversationSteps: [] }))],
    'running suffix': [task('partial-tool-call', { args: { agentId }, ...success({ resultSuffix: 'preview before final; ' }) })],
    'final callback': [task('tool-call-completed', success({
      agentId, isBackground: false, conversationSteps: [thinking('first final reasoning; '), thinking('next final reasoning; ')],
    }))],
    'final mirror': [mirror('completed', success({ agentId, isBackground: false, conversationSteps: [thinking('first final reasoning; ')] }))],
    'final suffix': [task('tool-call-completed', success({ isBackground: false, resultSuffix: 'final suffix; ' }))],
    'terminal metadata': [mirror('completed', { result: undefined })],
    'callback failure': [task('tool-call-completed', error)],
    'terminal failure': [mirror('error', error)],
    'background handoff': [task('tool-call-completed', success({ isBackground: true, backgroundReason: 'agentRequest' }))],
    'agent cancellation': [agent('canceled', 'X0 ')],
    'agent completion': [agent('completed', 'D0 ')],
    'full ingress': [agent('running', 'P0 '), ...Array.from({ length: 7 }, () => delta('step-completed', { stepId: 1 }))],
    'nested partial': [nested('partial-tool-call', { args: { agentId: nestedAgent } })],
    'nested started': [nested('tool-call-started', { args: { agentId: nestedAgent } })],
    'nested completed': [nested('tool-call-completed', success({ agentId: nestedAgent, conversationSteps: [thinking('nested final ')] }))],
    'nested wire running': [nestedWire(undefined)],
    'nested wire completed': [nestedWire({ success: { agentId: nestedAgent, conversationSteps: [thinking('nested final '), thinking('nested extension ')] } })],
    'nested wire error': [nestedWire({ error: { error: 'Native nested failure' } })],
    'nested agent text': [stream('task', { agent_id: nestedAgent, status: 'running', text: 'N0 ' })],
    'parent text': [delta('text-delta', { text: 'parent 0; ' })],
    'reconnecting': [{ source: 'connection', value: { state: 'reconnecting', attempt: 2 } }],
    'connected': [{ source: 'connection', value: { state: 'connected' } }],
  } satisfies Record<Source, readonly object[]>;
  assert.deepEqual(Object.keys(census).sort(), Object.keys(sources).sort());
  for (const symbol of Object.keys(census) as Source[]) {
    const frames = sources[symbol](0);
    const shape = census[symbol];
    assert.equal(frames.length, shape.length, symbol);
    frames.forEach((frame, index) => assert.partialDeepStrictEqual(frame, shape[index], symbol));
  }
  assert.deepEqual(exits, ['end', 'crash', 'cancel', 'interrupt', 'close', 'dispose']);
  const recorded = capturedNested.rows.flatMap(({ source, payload }) => source === 'delta' &&
    payload.type === 'tool-call-delta' && 'toolCall' in payload.taskUpdate && payload.taskUpdate.toolCall.type === 'task'
    ? [payload.taskUpdate.type] : []);
  const replayed = (['nested partial', 'nested started', 'nested completed'] as const).flatMap((symbol) =>
    sources[symbol]().flatMap(({ source, value }) =>
      source === 'callback' && value.type === 'tool-call-delta' ? [value.taskUpdate.type] : []));
  assert.deepEqual(replayed, recorded, 'every paid nested callback phase is in the alphabet');
});

test('completed Task steps retain attachment across both bounds and all exits', async (t) => {
  const { actual, provisionalCount } = taskReplay(t);
  const completedStep = callback({ ...ids, type: 'tool-call-delta', taskUpdate: {
    type: 'step-completed', stepId: 1, stepDurationMs: 0,
  } });
  let linkedSteps = 0;
  for (const small of [false, true]) for (const exit of exits) {
    const notices = [...sources['full ingress'](0), ...sources['call text'](1), completedStep,
      taskCall('tool-call-completed', undefined, { agentId, conversationSteps: [{ assistantMessage: { text: 'P0 C1 extension' } }] }),
    ];
    const output = await actual(notices, exit, small);
    assert.equal(provisionalCount(), Number(small));
    if (output !== undefined) {
      const content = output.flatMap((event) => event.type === 'content.delta' ? [event.payload.delta] : []).join('');
      assert.equal(content, 'P0 C1 extension');
      assert.equal(output.findLast((event) => event.type === 'collaboration.updated')?.payload.node.outcome?.kind, 'completed');
    }
    linkedSteps++;
  }
  assert.equal(linkedSteps, 2 * exits.length);
  t.diagnostic(`${linkedSteps} completed-step attachment traces across both bounds and all exits`);
});

test('the Task retry oracle preserves item evidence at every observation gap', async (t) => {
  const { actual, assertTrace } = taskReplay(t);
  const childText = 'Before reconnect. After reconnect.';
  const finalText = childText + ' Native extension.';
  let retrySnapshots = 0;
  for (const small of [false, true]) for (const exit of ['end', 'crash'] as const) {
    for (let split = 1; split < childText.length; split++) {
      const child = (text: string) => callback({ ...ids, type: 'tool-call-delta', taskUpdate: { type: 'text-delta', text } });
      const frames = [...sources['start args'](), child(childText.slice(0, split)),
        ...connectionSources.flatMap((source) => sources[source]()), child(childText.slice(split)),
        taskCall('tool-call-completed', undefined, { agentId, conversationSteps: [{ assistantMessage: { text: finalText } }] }),
        ...sources['parent text'](0),
      ];
      const output = await actual(frames, exit, small);
      assert(output);
      const deltas = output.filter((event) => event.type === 'content.delta');
      const ownText = deltas.filter((event) => event.providerRefs?.conversationId === agentId);
      assert.equal(ownText.map(({ payload }) => payload.delta).join(''), finalText);
      assert.equal(new Set(ownText.map(({ payload }) => payload.itemId)).size, 1);
      assert.equal(deltas.at(-1)?.payload.delta, 'parent 0; ');
      assert.equal(output.findLast((event) => event.type === 'collaboration.updated')?.payload.node.outcome?.kind, 'completed');
      retrySnapshots++;
    }
  }
  assert.equal(retrySnapshots, 4 * (childText.length - 1));
  t.diagnostic(`${retrySnapshots} matching and extending Task snapshots across a retry`);

  for (const small of [false, true]) {
    const observations = observationsAt(small);
    // Connection states occupy ingress positions without adding native item
    // evidence. Exercise each gap with and without replacement output.
    async function assertRetry(left: Source, signals: typeof connectionSources | readonly ['reconnecting'],
      exit: 'end' | 'crash', right?: Source) {
      const symbols = [left, ...signals, ...(right === undefined ? [] : [right])];
      const key = JSON.stringify([small, symbols, exit]);
      const output = await assertTrace(symbols, exit, small, key);
      assert(output);
      const retry = output.findIndex((event) => event.type === 'runtime.retrying');
      assert(retry >= 0, key);
      const outcome = exit === 'crash' ? 'failed' : 'completed';
      assert.equal(output.findLast((event) => event.type === 'turn.completed')?.payload.outcome, outcome, key);
      if (left !== 'parent text') return;
      const text = output.filter((event) => event.type === 'content.delta');
      const itemId = text[0]?.payload.itemId;
      const completion = output.find((event) => event.type === 'item.completed' && event.payload.itemId === itemId);
      assert(completion?.type === 'item.completed', key);
      assert(output.indexOf(completion) > retry, key);
      if (right === 'parent text') assert.deepEqual(text.map(({ payload }) => payload.itemId), [itemId, itemId], key);
      if (right === undefined || right === 'parent text') assert.equal(completion.payload.status, outcome, key);
    }
    let retries = 0;
    for (const left of observations) {
      for (const right of observations) for (const exit of ['end', 'crash'] as const) {
        await assertRetry(left, connectionSources, exit, right);
        retries++;
      }
      for (const signals of [['reconnecting'] as const, connectionSources]) {
        for (const exit of ['end', 'crash'] as const) {
          await assertRetry(left, signals, exit);
          retries++;
        }
      }
    }
    assert.equal(retries, 2 * observations.length ** 2 + 4 * observations.length);
    t.diagnostic(`${retries} retry gap traces at ${small ? '8 items' : 'the default bound'}`);
  }
});
