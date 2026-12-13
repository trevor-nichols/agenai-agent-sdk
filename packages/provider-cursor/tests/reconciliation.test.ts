// ------------------------------------------------------------------------------------------------
//                reconciliation.test.ts - Cursor identity and tool settlement across native sources
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { parseAgentTurnId } from '@agen-ai/agent-protocol';
import { createScriptedCursorSdk, type CursorSdkFixtureRow } from '../src/testing/index.js';
import { collect, events, fakeKey, sessionInput, turn } from './support.js';
import { routes, withCredentialRoute } from './support/credentialRoutes.js';
import { compatibility } from './support/recordings.js';

const context = { agent_id: compatibility.agentId, run_id: compatibility.result.id };
const smallQueue = { maximumQueuedItems: 8 } as const;

async function replay(rows: CursorSdkFixtureRow[], ordered: boolean,
  limits?: { maximumQueuedItems?: number; maximumQueuedBytes?: number }, extraSecretValues?: readonly string[]) {
  const sdk = createScriptedCursorSdk({ ...compatibility, rows, recordedStream: true,
    result: { id: compatibility.result.id, status: 'finished' } }, { ordered });
  const diagnostics: string[] = [];
  const output = await withCredentialRoute('none', sdk, async ({ instance }) => {
    const session = await instance.adapter.createSession(sessionInput);
    return events(await collect(session.startTurn(turn).outputs));
  }, { ...(limits ? { limits } : {}), ...(extraSecretValues ? { extraSecretValues } : {}),
    onDiagnostic: ({ reasonCode }) => diagnostics.push(reasonCode),
  });
  assert.equal(output.findLast((event) => event.type === 'turn.completed')?.payload.outcome, 'completed');
  assert(!sdk.calls.effects.includes('cancel'));
  assert.deepEqual(sdk.calls.wire, rows);
  return { output, diagnostics };
}

test('late Task identity drains both native sources before publishing one child outcome', async () => {
  const callId = 'task-unbound';
  const agentId = 'native-child-A';
  const taskArgs = { description: 'Inspect', prompt: 'Inspect' };
  const taskStart = { source: 'delta', payload: { type: 'tool-call-started', callId, modelCallId: 'model',
    toolCall: { type: 'task', args: taskArgs } } } satisfies CursorSdkFixtureRow;
  const startMirror = { source: 'message', payload: { ...context, type: 'tool_call', call_id: callId,
    name: 'task', status: 'running', args: taskArgs } } satisfies CursorSdkFixtureRow;
  const callback = { source: 'delta', payload: { type: 'tool-call-delta', callId, modelCallId: 'model',
    taskUpdate: { type: 'text-delta', text: 'earlier callback\n' } } } satisfies CursorSdkFixtureRow;
  const result = { status: 'success', value: { agentId, isBackground: false, backgroundReason: 'unspecified' } } as const;
  const end = { source: 'delta', payload: { type: 'tool-call-completed', callId, modelCallId: 'model',
    toolCall: { type: 'task', args: taskArgs, result } } } satisfies CursorSdkFixtureRow;
  const endMirror = { source: 'message', payload: { ...context, type: 'tool_call', call_id: callId,
    name: 'task', status: 'completed', args: taskArgs, result } } satisfies CursorSdkFixtureRow;

  const permutations = [['callback', 'stream', 'bind'], ['callback', 'bind', 'stream'],
    ['stream', 'callback', 'bind'], ['stream', 'bind', 'callback'],
    ['bind', 'callback', 'stream'], ['bind', 'stream', 'callback']] as const;
  let cases = 0;
  for (const limits of [undefined, smallQueue]) for (const ordered of [false, true]) {
    for (const binding of ['callback', 'mirror', 'paired'] as const) for (const status of ['running', 'completed', 'error', 'canceled'] as const) {
      for (const order of permutations) for (const streamFirst of [false, true]) {
        if (streamFirst && order[0] !== 'stream') continue;
        const stream = { source: 'message', payload: { ...context, agent_id: agentId, type: 'task',
          status, text: 'later stream\n' } } satisfies CursorSdkFixtureRow;
        const rowsByKind: Record<typeof order[number], CursorSdkFixtureRow[]> = {
          callback: [callback], stream: [stream],
          bind: binding === 'callback' ? [end] : binding === 'mirror' ? [endMirror] : [end, endMirror],
        };
        const start = [taskStart, startMirror];
        const rows = streamFirst ? [stream, ...start, ...order.slice(1).flatMap((key) => rowsByKind[key])]
          : [...start, ...order.flatMap((key) => rowsByKind[key])];
        const { output } = await replay(rows, ordered, limits);
        const nodes = output.filter((event) => event.type === 'collaboration.updated');
        const label = JSON.stringify({ limits, ordered, binding, status, order, streamFirst });
        assert.equal(new Set(nodes.map(({ payload }) => payload.node.collaborationId)).size, 1, label);
        assert.equal(new Set(nodes.map(({ providerRefs }) => providerRefs?.itemId)).size, 1, label);
        assert(nodes.every(({ providerRefs }) => !providerRefs?.conversationId || providerRefs.conversationId === agentId), label);
        const content = output.filter((event) => event.type === 'content.delta');
        assert(content.every(({ providerRefs }) => !providerRefs?.conversationId || providerRefs.conversationId === agentId), label);
        assert.equal(content.map(({ payload }) => payload.delta).join(''), order.filter((key) => key !== 'bind')
          .map((key) => key === 'callback' ? callback.payload.taskUpdate.text : stream.payload.text).join(''), label);
        const settlements = nodes.filter(({ payload }) => payload.node.outcome);
        assert.equal(settlements.length, 1, label);
        assert.equal(settlements[0]?.payload.node.outcome?.kind,
          status === 'error' ? 'failed' : status === 'canceled' ? 'canceled' : 'completed', label);
        assert(output.indexOf(settlements[0]!) > output.indexOf(content.at(-1)!), label);
        cases++;
      }
    }
  }
  assert.equal(cases, 384);
});

test('a known background agent drains an unidentified resumption before its stream outcome', async () => {
  const agentId = 'known-background-agent';
  const task = { callId: 'original', modelCallId: 'model' };
  const args = { description: 'Inspect', prompt: 'Inspect', agentId };
  for (const ordered of [false, true]) {
    const rows: CursorSdkFixtureRow[] = [
      { source: 'delta', payload: { ...task, type: 'tool-call-started', toolCall: { type: 'task', args } } },
      { source: 'delta', payload: { ...task, type: 'tool-call-completed', toolCall: { type: 'task', args, result: {
        status: 'success', value: { agentId, isBackground: true, backgroundReason: 'agentRequest' },
      } } } },
    ];
    const sdk = createScriptedCursorSdk({ ...compatibility, rows, result: { id: compatibility.result.id, status: 'finished' } }, { ordered });
    await withCredentialRoute('none', sdk, async ({ instance }) => {
      const session = await instance.adapter.createSession(sessionInput);
      const first = events(await collect(session.startTurn(turn).outputs)).find((event) => event.type === 'collaboration.updated');
      assert(first?.type === 'collaboration.updated');
      const resumed = { callId: 'resumed', modelCallId: 'model' };
      const unknownArgs = { description: 'Inspect', prompt: 'Inspect' };
      rows.splice(0, rows.length,
        { source: 'delta', payload: { ...resumed, type: 'tool-call-started', toolCall: { type: 'task', args: unknownArgs } } },
        { source: 'delta', payload: { ...resumed, type: 'tool-call-delta', taskUpdate: { type: 'text-delta', text: 'one\n' } } },
        { source: 'message', payload: { ...context, type: 'task', agent_id: agentId, status: 'completed', text: 'two\n' } },
        { source: 'delta', payload: { ...task, type: 'tool-call-delta', taskUpdate: { type: 'text-delta', text: 'three\n' } } },
        { source: 'delta', payload: { ...resumed, type: 'tool-call-completed', toolCall: { type: 'task', args: unknownArgs, result: {
          status: 'success', value: { agentId, isBackground: false, backgroundReason: 'unspecified' },
        } } } });
      const output = events(await collect(session.startTurn({ ...turn, turnId: parseAgentTurnId('turn:resumed') }).outputs));
      const graph = output.filter((event) => event.type === 'collaboration.updated');
      assert.equal(graph.at(-1)?.payload.node.collaborationId, first.payload.node.collaborationId);
      const linked = graph.findLast(({ payload }) => payload.node.collaborationId !== first.payload.node.collaborationId);
      assert.equal(linked?.providerRefs?.itemId, graph.at(-1)?.providerRefs?.itemId);
      assert.equal(graph.at(-1)?.payload.node.outcome?.kind, 'completed');
      assert.equal(output.filter((event) => event.type === 'content.delta').map(({ payload }) => payload.delta).join(''), 'one\ntwo\nthree\n');
    });
  }
});

const shellArgs = { command: 'printf fixture' };
function shellStart(callId: string): CursorSdkFixtureRow[] {
  return [
    { source: 'delta', payload: { type: 'tool-call-started', callId, modelCallId: 'model',
      toolCall: { type: 'shell', args: shellArgs } } },
    { source: 'message', payload: { ...context, type: 'tool_call', name: 'shell', call_id: callId,
      status: 'running', args: shellArgs } },
  ];
}

test('overflow leaves a shell completion open for its terminal mirror', async () => {
  const callId = 'pending-terminal-shell';
  const left = { status: 'success', value: { exitCode: 0, signal: '', executionTime: 1, stdout: 'left', stderr: '' } } as const;
  const rights = { status: 'success', value: { exitCode: 0, stderr: 'native mirror stderr' } } as const;
  let cases = 0;
  for (const limit of ['items', 'bytes'] as const) for (const mirror of [true, false]) {
    const pressure = Array.from({ length: limit === 'items' ? 8 : 1 }, (_, i) => ({
      source: 'delta', payload: { type: 'text-delta', text: limit === 'items' ? `unmatched ${i}\n` : 'x'.repeat(66_000) },
    } satisfies CursorSdkFixtureRow));
    const rows: CursorSdkFixtureRow[] = [
      ...shellStart(callId),
      { source: 'delta', payload: { type: 'tool-call-completed', callId, modelCallId: 'model',
        toolCall: { type: 'shell', args: shellArgs, result: left } } },
      ...pressure,
      ...(mirror ? [{ source: 'message', payload: { ...context, type: 'tool_call', call_id: callId,
        name: 'shell', status: 'completed', args: shellArgs, result: rights } } satisfies CursorSdkFixtureRow] : []),
    ];
    const { output } = await replay(rows, true, limit === 'items' ? smallQueue : { maximumQueuedBytes: 64 * 1024 });
    const deltas = output.filter((event) => event.type === 'content.delta').filter((event) => event.payload.streamKind === 'command_output');
    assert.equal(deltas.map(({ payload }) => payload.delta).join(''), 'left' + (mirror ? rights.value.stderr : ''), limit);
    const completions = output.filter((event) => event.type === 'item.completed' && event.payload.itemKind === 'command_execution');
    assert.equal(completions.length, 1, limit);
    assert(output.indexOf(completions[0]!) > output.indexOf(deltas.at(-1)!), limit);
    assert(output.indexOf(completions[0]!) > output.findLastIndex((event) =>
      event.type === 'content.delta' && event.payload.streamKind === 'assistant_text'), limit);
    cases++;
  }
  assert.equal(cases, 4);
});

test('compaction retains its final native summary across intervening observations', async () => {
  const summary = 'Final native summary.';
  const rows: CursorSdkFixtureRow[] = [
    { source: 'delta', payload: { type: 'summary-started' } },
    { source: 'delta', payload: { type: 'text-delta', text: 'first unmatched text' } },
    { source: 'delta', payload: { type: 'summary-completed', failed: false } },
    ...Array.from({ length: 8 }, (_, i) => ({
      source: 'delta', payload: { type: 'text-delta', text: `unmatched ${i}\n` },
    } satisfies CursorSdkFixtureRow)),
    { source: 'delta', payload: { type: 'summary', summary } },
    { source: 'message', payload: { ...context, type: 'summary', status: 'completed' } },
  ];
  const { output } = await replay(rows, true, smallQueue);
  const compactions = output.filter((event) => event.type === 'item.completed').filter((event) =>
    event.payload.itemKind === 'context_compaction');
  assert.equal(compactions.length, 1);
  assert.equal(compactions[0]?.payload.summary, summary);
  assert.equal(compactions[0]?.payload.status, 'completed');
});

test('each shell item that relaxes its ordering reports one diagnostic', async () => {
  const rows: CursorSdkFixtureRow[] = [];
  for (const callId of ['first', 'second']) {
    rows.push(...shellStart(callId));
    rows.push({ source: 'delta', payload: { type: 'shell-output-delta', event: { case: 'stdout', value: { data: 't' } } } });
    for (let index = 0; index < 18; index++) rows.push({ source: 'delta', payload: { type: 'shell-output-delta',
      event: { case: 'stderr', value: { data: String(index) + '\n' } } } });
    rows.push({ source: 'message', payload: { ...context, type: 'tool_call', call_id: callId, name: 'shell',
      status: 'completed', args: shellArgs, result: { status: 'success', value: { exitCode: 0 } } } });
  }
  const { diagnostics } = await replay(rows, true, smallQueue, ['test-fixture-ordering-placeholder']);
  assert.equal(diagnostics.filter((code) => code === 'cursor_shell_order_relaxed').length, 2);
});

const taskId = 'task-fold';
const childId = 'child-fold';
const bareArgs = { description: 'Inspect', prompt: 'Inspect' };
type TaskArgs = typeof bareArgs & { agentId?: string; resume?: string };
const ids = { callId: taskId, modelCallId: 'model' };
const childSteps = (text: string) => [{ assistantMessage: { text } }];
const stepsResult = (text: string) => ({ conversationSteps: childSteps(text) });

function taskDelta(phase: 'tool-call-started' | 'partial-tool-call' | 'tool-call-completed',
  args: TaskArgs = bareArgs,
  value?: Record<string, unknown>): CursorSdkFixtureRow {
  return { source: 'delta', payload: { ...ids, type: phase, toolCall: { type: 'task', args,
    ...(value === undefined ? {} : { result: { status: 'success', value: { isBackground: false, backgroundReason: 'unspecified', ...value } } }),
  } } };
}

function taskMirror(status: 'running' | 'completed' | 'error', args: TaskArgs = bareArgs, result?: unknown): CursorSdkFixtureRow {
  return { source: 'message', payload: { ...context, type: 'tool_call', call_id: taskId, name: 'task',
    args, status, ...(result === undefined ? {} : { result }),
  } };
}

function childText(text: string): CursorSdkFixtureRow {
  return { source: 'delta', payload: { ...ids, type: 'tool-call-delta', taskUpdate: { type: 'text-delta', text } } };
}

function agentText(text: string, status = 'running'): CursorSdkFixtureRow {
  return { source: 'message', payload: { ...context, type: 'task', agent_id: childId, text, status } };
}

function transcript(output: Awaited<ReturnType<typeof replay>>['output'], kind = 'assistant_text') {
  return output.flatMap((event) => event.type === 'content.delta' && event.payload.streamKind === kind
    ? [event.payload.delta] : []).join('');
}

test('a Task completion survives ingress pressure through the final fold', async () => {
  for (const limits of [undefined, smallQueue]) {
    const rows: CursorSdkFixtureRow[] = [
      taskDelta('tool-call-started'),
      taskDelta('tool-call-completed', bareArgs, stepsResult('native Task snapshot')),
      ...Array.from({ length: limits?.maximumQueuedItems ?? 4096 }, () =>
        ({ source: 'delta', payload: { type: 'text-delta', text: '.' } }) satisfies CursorSdkFixtureRow),
    ];
    const { output } = await replay(rows, true, limits);
    assert.equal(transcript(output), 'native Task snapshot' + '.'.repeat(limits?.maximumQueuedItems ?? 4096),
      'Task snapshot survives ingress pressure in its arrival position');
    assert.equal(output.findLast((event) => event.type === 'collaboration.updated')?.payload.node.outcome?.kind, 'completed');
  }
});

test('unresolved ingress releases its head at capacity and later links that same publication', async () => {
  for (const limits of [smallQueue, undefined]) {
    const count = limits?.maximumQueuedItems ?? 4300;
    const body = 'A'.repeat(limits ? 2 : 2000);
    const rows = [agentText('head\n'),
      ...Array.from({ length: count }, (_, index) => childText(`${index} ${body}\n`)),
      taskMirror('running', { ...bareArgs, agentId: childId }),
      agentText('tail\n', 'completed'),
    ];
    const { output, diagnostics } = await replay(rows, true, limits);
    assert.equal(diagnostics.filter((code) => code === 'cursor_task_identity_provisional').length, 1,
      'ingress publishes one provisional head while the producer can still send its link');
    const expected = 'head\n' + Array.from({ length: count }, (_, index) => `${index} ${body}\n`).join('') + 'tail\n';
    assert(transcript(output) === expected, 'capacity publication keeps every fragment in arrival order');
    const graph = output.filter((event) => event.type === 'collaboration.updated');
    const provisional = graph[0]?.payload.node.collaborationId;
    const terminal = graph.at(-1);
    assert(provisional && terminal);
    assert.notEqual(terminal.payload.node.collaborationId, provisional);
    const attachment = graph.findLast(({ payload }) => payload.node.collaborationId === provisional);
    assert.equal(attachment?.providerRefs?.itemId, terminal.providerRefs?.itemId);
    assert.equal(terminal.payload.node.outcome?.kind, 'completed');
    assert.equal(new Set(graph.map(({ payload }) => payload.node.collaborationId)).size, 2);
  }
});

test('unlinked callback and stream observations publish at their own positions', async () => {
  for (const limits of [undefined, smallQueue]) {
    const { output } = await replay([taskDelta('tool-call-started'), childText('A1 '), agentText('B1 '), childText('A2')], true, limits);
    assert.equal(transcript(output), 'A1 B1 A2', 'unresolved agent text keeps its ingress position');
  }
});

test('Task stream arguments link a child before draining its buffered observations', async () => {
  const rows = [taskDelta('tool-call-started'), childText('callback '), agentText('stream '),
    taskMirror('running', { ...bareArgs, agentId: childId }), childText('follow-up')];
  for (const limits of [undefined, smallQueue]) for (const ordered of [false, true]) {
    const { output, diagnostics } = await replay(rows, ordered, limits);
    const graph = output.filter((event) => event.type === 'collaboration.updated');
    assert.equal(new Set(graph.map(({ payload }) => payload.node.collaborationId)).size, 1, 'args-only Task link resolves one child');
    assert.equal(transcript(output), 'callback stream follow-up');
    assert.equal(graph.at(-1)?.providerRefs?.conversationId, childId);
    assert(!diagnostics.includes('cursor_task_identity_provisional'));
  }
});

test('terminal Task copies preserve both the complete snapshot and a separately reported suffix', async () => {
  const args = { ...bareArgs, agentId: childId };
  const full = taskDelta('tool-call-completed', args, { agentId: childId, ...stepsResult('full snapshot') });
  const suffix = taskMirror('completed', args, { status: 'success', value: {
    agentId: childId, isBackground: false, resultSuffix: ' and suffix',
  } });
  for (const limits of [undefined, smallQueue]) for (const copies of [[full, suffix], [suffix, full]]) {
    const rows: CursorSdkFixtureRow[] = [taskDelta('tool-call-started', args)];
    const expected: string[] = [];
    for (const [index, copy] of copies.entries()) {
      const text = ` parent ${index + 1}.`;
      rows.push(copy, { source: 'delta', payload: { type: 'text-delta', text } });
      expected.push(copy === full ? 'full snapshot' : ' and suffix', text);
    }
    const { output } = await replay(rows, true, limits);
    assert.equal(transcript(output), expected.join(''), 'each terminal copy publishes new text before the next parent text');
    assert.deepEqual(output.flatMap((event) => event.type === 'collaboration.updated' && event.payload.node.outcome
      ? [event.payload.node.outcome.kind] : []), ['completed']);
  }
});

test('terminal Task copies extend each step by native text regardless of additive fields', async () => {
  const args = { ...bareArgs, agentId: childId };
  const full = taskDelta('tool-call-completed', args, stepsResult('The complete answer.'));
  for (const limits of [undefined, smallQueue]) for (const ordered of [false, true]) for (const extra of ['x'.repeat(1_000), '']) {
    const copy = (text: string, note?: string) => taskMirror('completed', args, { status: 'success', value: {
      agentId: childId, isBackground: false, conversationSteps: [
        { assistantMessage: { text }, ...(extra ? { futureMetadata: extra } : {}) },
        ...(note ? [{ thinkingMessage: { text: note } }] : []),
      ],
    } });
    const singleStep = await replay([full, copy('answer.')], ordered, limits);
    assert.equal(transcript(singleStep.output), 'The complete answer.', 'metadata cannot rank an equal-step final copy');
    const divergent = copy('answer.', 'A new step.');
    const extended = copy('The complete answer. More.', 'A new step. More.');
    for (const extension of [false, true]) {
      const { output } = await replay([full, divergent, ...(extension ? [extended] : [])], ordered, limits);
      const stream = (kind: 'assistant_text' | 'reasoning_text') => output.flatMap((event) =>
        event.type === 'content.delta' && event.payload.streamKind === kind ? [event.payload.delta] : []).join('');
      assert.equal(stream('assistant_text'), 'The complete answer.' + (extension ? ' More.' : ''));
      assert.equal(stream('reasoning_text'), 'A new step.' + (extension ? ' More.' : ''));
    }
  }
});

test('a terminal mirror cannot promote a running Task or shell snapshot', async () => {
  const sh = 'lagging-shell';
  const shellPartial: CursorSdkFixtureRow = {
    source: 'delta', payload: { type: 'partial-tool-call', modelCallId: 'model', callId: sh, toolCall: {
      type: 'shell', args: shellArgs, result: { status: 'success', value: {
        stdout: 'one\n', stderr: '', executionTime: 1, exitCode: 0, signal: '',
      } },
    } },
  };
  const shellMirror: CursorSdkFixtureRow = { source: 'message', payload: { ...context, type: 'tool_call',
    name: 'shell', call_id: sh, status: 'completed', args: shellArgs, result: { status: 'success', value: { exitCode: 0 } },
  } };
  const args = { ...bareArgs, agentId: childId };
  for (const limits of [undefined, smallQueue]) {
    const rows: CursorSdkFixtureRow[] = [
      ...shellStart(sh),
      ...['one\n', 'two\n'].map((data) => ({ source: 'delta', payload: {
        type: 'shell-output-delta', event: { case: 'stdout', value: { data } },
      } }) satisfies CursorSdkFixtureRow),
      shellPartial, shellMirror, taskDelta('tool-call-started', args),
      childText('hello '), childText('world'),
      taskDelta('partial-tool-call', args, stepsResult('hello ')),
      taskMirror('completed', args, { status: 'success', value: { agentId: childId, isBackground: false } }),
    ];
    const { output } = await replay(rows, true, limits);
    assert.equal(transcript(output, 'command_output'), 'one\ntwo\n', 'shell snapshot keeps its own running phase');
    assert.equal(transcript(output), 'hello world', 'Task snapshot keeps its own running phase');
  }
});

test('a nested Task wire step supplies its child link and its own terminal copy', async () => {
  const parentId = 'root-child';
  const nestedId = 'nested-wire-child';
  const nestedCall = 'nested-wire-task';
  const nested = (taskUpdate: Extract<Extract<CursorSdkFixtureRow, { source: 'delta' }>['payload'], { type: 'tool-call-delta' }>['taskUpdate']): CursorSdkFixtureRow => ({
    source: 'delta', payload: { ...ids, type: 'tool-call-delta', taskUpdate },
  });
  const nestedStart = nested({ type: 'tool-call-started', callId: nestedCall, modelCallId: 'nested-model',
    toolCall: { type: 'task', args: bareArgs },
  });
  const nestedText = { source: 'message', payload: { ...context, type: 'task', agent_id: nestedId,
    status: 'running', text: 'nested live',
  } } as const satisfies CursorSdkFixtureRow;
  const snapshot = taskDelta('tool-call-completed', { ...bareArgs, agentId: parentId }, { conversationSteps: [{
    toolCall: { toolCallId: nestedCall, taskToolCall: { args: bareArgs,
      result: { success: { agentId: nestedId, ...stepsResult('nested live and snapshot') } },
    } },
  }] });
  for (const bound of [undefined, smallQueue]) for (const rows of [[nestedStart, nestedText, snapshot], [nestedText, nestedStart, snapshot]]) {
    const { output } = await replay([taskDelta('tool-call-started', { ...bareArgs, agentId: parentId }), ...rows], true, bound);
    const graph = output.filter((event) => event.type === 'collaboration.updated');
    const parent = graph.find(({ providerRefs }) => providerRefs?.conversationId === parentId);
    const nested = graph.findLast(({ providerRefs }) => providerRefs?.conversationId === nestedId);
    assert(parent && nested);
    assert.equal(nested.payload.node.parentCollaborationId, parent.payload.node.collaborationId);
    assert.equal(nested.payload.node.outcome?.kind, 'completed');
    assert.equal(transcript(output), 'nested live and snapshot');
    assert.equal(new Set(graph.map(({ payload }) => payload.node.collaborationId)).size, 2);
  }
});

test('a provisional step retains its credential hold and published position through attachment', async () => {
  let cases = 0;
  const twin = 'Q'.repeat(fakeKey.length);
  const filler = Array.from({ length: 7 }, (): CursorSdkFixtureRow => ({ source: 'delta', payload: { type: 'step-completed', stepId: 1, stepDurationMs: 0 } }));
  function rows(value: string, split: number): CursorSdkFixtureRow[] {
    return [agentText('result ' + value.slice(0, split)), ...filler,
      taskMirror('running', { ...bareArgs, agentId: childId }),
      childText(value.slice(split) + ' done'),
      taskDelta('tool-call-completed', bareArgs, stepsResult('result ' + value + ' done')),
    ];
  }
  async function run(route: typeof routes[number] | 'none', recording: CursorSdkFixtureRow[], ordered: boolean) {
    const sdk = createScriptedCursorSdk({ ...compatibility, rows: recording, recordedStream: true,
      result: { ...compatibility.result, status: 'finished' } }, { ordered });
    return withCredentialRoute(route, sdk, async ({ instance }) => {
      const session = await instance.adapter.createSession(sessionInput);
      const output = events(await collect(session.startTurn(turn).outputs));
      assert.equal(output.findLast((event) => event.type === 'turn.completed')?.payload.outcome, 'completed');
      assert.deepEqual(sdk.calls.wire, recording);
      const content = output.filter((event) => event.type === 'content.delta');
      assert.equal(new Set(content.map(({ payload }) => payload.itemId)).size, 1);
      return transcript(output);
    }, { limits: smallQueue });
  }
  for (const ordered of [false, true]) for (let split = 1; split < fakeKey.length; split++) {
    const control = rows(twin, split);
    const baseline = await run('none', control, ordered);
    assert.equal(baseline, 'result ' + twin + ' done');
    for (const route of routes) {
      assert.equal(await run(route, control, ordered), baseline);
      assert.equal(await run(route, rows(fakeKey, split), ordered), 'result [REDACTED] done');
      cases++;
    }
  }
  assert.equal(cases, 2 * (fakeKey.length - 1) * routes.length);
});

test('a later resumption cannot replace an agent’s established call reference', async () => {
  const args = { ...bareArgs, agentId: childId };
  const resumed: CursorSdkFixtureRow = { source: 'message', payload: { ...context, type: 'tool_call', call_id: 'resumed-call',
    name: 'task', status: 'running', args,
  } };
  for (const limits of [undefined, smallQueue]) {
    const { output } = await replay([taskDelta('tool-call-started', args), childText('before '), resumed, agentText('after', 'completed')],
      true, limits);
    const graph = output.filter((event) => event.type === 'collaboration.updated');
    assert.equal(new Set(graph.map(({ providerRefs }) => providerRefs?.itemId)).size, 1, 'agent association keeps the first call reference');
    assert.equal(new Set(graph.map(({ payload }) => payload.node.collaborationId)).size, 1);
    assert.equal(transcript(output), 'before after');
    assert.equal(graph.at(-1)?.payload.node.outcome?.kind, 'completed');
  }
});

test('a final Task snapshot advances the joined position of previously published fragments', async () => {
  const filler = Array.from({ length: 7 }, (): CursorSdkFixtureRow => ({
    source: 'delta', payload: { type: 'step-completed', stepId: 1, stepDurationMs: 0 },
  }));
  const rows = [childText('first '), agentText('second '), ...filler, childText('third '),
    taskMirror('running', { ...bareArgs, agentId: childId }),
    taskDelta('tool-call-completed', bareArgs, stepsResult('first second third fourth')),
  ];
  for (const limits of [undefined, smallQueue]) {
    const { output } = await replay(rows, true, limits);
    assert.equal(transcript(output), 'first second third fourth', 'terminal snapshot advances the combined published position');
    assert.equal(output.findLast((event) => event.type === 'collaboration.updated')?.payload.node.progress,
      'first second third fourth');
  }
});

test('a late link includes a completed step in the native text position', async () => {
  const filler = Array.from({ length: 7 }, (): CursorSdkFixtureRow => ({
    source: 'delta', payload: { type: 'step-completed', stepId: 1, stepDurationMs: 0 },
  }));
  const marker: CursorSdkFixtureRow = { source: 'delta', payload: { ...ids, type: 'tool-call-delta', taskUpdate: {
    type: 'step-completed', stepId: 1, stepDurationMs: 0,
  } } };
  const rows = [agentText('first '), ...filler, childText('second '), marker,
    taskDelta('tool-call-completed', bareArgs, { agentId: childId, ...stepsResult('first second third') }),
  ];
  for (const limits of [undefined, smallQueue]) for (const ordered of [false, true]) {
    const { output } = await replay(rows, ordered, limits);
    assert.equal(transcript(output), 'first second third');
    assert.equal(output.findLast((event) => event.type === 'collaboration.updated')?.payload.node.progress, 'first second third');
  }
});

test('a root assistant mirror arriving before its own callback publishes its text once', async () => {
  const callback = (text: string): CursorSdkFixtureRow => ({ source: 'delta', payload: { type: 'text-delta', text } });
  const mirror = (text: string): CursorSdkFixtureRow => ({ source: 'message', payload: { ...context, type: 'assistant',
    message: { role: 'assistant', content: [{ type: 'text', text }] },
  } });
  for (const limits of [undefined, smallQueue]) {
    const rows = [callback('first '), mirror('second'), mirror('first '), callback('second')];
    assert.equal(transcript((await replay(rows, true, limits)).output), 'first second');
  }
});
