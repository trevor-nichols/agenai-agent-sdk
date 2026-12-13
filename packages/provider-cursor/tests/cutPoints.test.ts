// ------------------------------------------------------------------------------------------------
//                cutPoints.test.ts - Native recording prefixes across all turn exits
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { parseAgentProviderConversationId, parseAgentTurnId, type AgentEvent } from '@agen-ai/agent-protocol';
import type { InteractionUpdate, RunResult, SDKMessage, SendOptions } from '@cursor/sdk';
import { capturedTurn } from '../src/testing/fixtures/liveCursor142.js';
import { createScriptedCursorSdk, type CursorFixture, type CursorSdkFixtureRow } from '../src/testing/index.js';
import { createCursorProviderDriver } from '../src/node/index.js';
import { collect, definition, events, fakeKey, sessionInput, turn } from './support.js';
import { ordinary } from './support/credentialReplay.js';
import { routes, withCredentialOptions, type Route } from './support/credentialRoutes.js';
import { compatibility, recordings } from './support/recordings.js';

import { atCut, exits, pausedReader, smallQueue, type Exit } from './support/cutReplay.js';

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' ? value as Record<string, unknown> : {};
}

function fromPrefix(rows: CursorFixture['rows']) {
  const root = { assistant_text: '', reasoning_text: '' };
  const callbackText = new Map<string, number>();
  const shell = new Map<string, { command?: string; cwd?: string; exitCode?: number; durationMs?: number; signal?: string; text: string }>();
  const files = new Map<string, string>();
  const children = new Map<string, { agentId?: string; steps: { kind: string; text: string }[]; step?: { kind: string; text: string } }>();
  let latestShell: ReturnType<typeof shell.get>;
  let summary: string | undefined;
  let lastText: string | undefined;
  function rootText(kind: keyof typeof root, raw: unknown, mirror: boolean) {
    if (typeof raw !== 'string' || !raw) return;
    const key = JSON.stringify([kind, raw]);
    const pending = callbackText.get(key) ?? 0;
    if (mirror && pending) {
      callbackText.set(key, pending - 1);
      return;
    }
    if (!mirror) callbackText.set(key, pending + 1);
    root[kind] += raw;
    lastText = raw;
  }
  function tool(id: unknown, kind: unknown, args: Record<string, unknown>, result: Record<string, unknown>, childName: string, terminal: boolean) {
    if (typeof id !== 'string') return;
    const key = JSON.stringify([childName, id]);
    const value = record(result.value ?? result);
    if (kind === 'task') {
      const child = children.get(key) ?? { steps: [] };
      const identity = value.agentId ?? args.agentId ?? args.resume;
      if (typeof identity === 'string') child.agentId = identity;
      if (Array.isArray(value.conversationSteps)) {
        const snapshot = value.conversationSteps.flatMap((entry: unknown) => {
          const step = record(entry);
          const reasoning = record(step.thinkingMessage).text;
          const assistant = record(step.assistantMessage).text;
          return typeof reasoning === 'string' ? [{ kind: 'reasoning_text', text: reasoning }]
            : typeof assistant === 'string' ? [{ kind: 'assistant_text', text: assistant }] : [];
        });
        if (terminal) child.steps = snapshot;
        else for (const [index, step] of snapshot.entries()) {
          const streamed = child.steps[index];
          if (!streamed || (streamed.kind === step.kind && step.text.startsWith(streamed.text))) child.steps[index] = step;
        }
        delete child.step;
        lastText = child.steps.at(-1)?.text ?? lastText;
      }
      children.set(key, child);
    }
    if (kind === 'shell') {
      const details = shell.get(key) ?? { text: '' };
      shell.set(key, details);
      latestShell = details;
      if (typeof args.command === 'string') details.command = args.command;
      if (typeof args.workingDirectory === 'string') details.cwd ??= args.workingDirectory;
      if (typeof value.exitCode === 'number') details.exitCode = value.exitCode;
      if (typeof value.executionTime === 'number') details.durationMs = value.executionTime;
      if (typeof value.signal === 'string' && value.signal) details.signal = value.signal;
      const output = [value.stdout, value.stderr].filter((part) => typeof part === 'string').join('');
      if (output.length >= details.text.length) details.text = output;
      if (output) lastText = output;
    }
    if (kind === 'edit' && typeof value.diffString === 'string') {
      files.set(key, value.diffString);
      lastText = value.diffString;
    }
  }
  function delta(update: Record<string, unknown>, parent = '') {
    if (update.type === 'tool-call-delta' && typeof update.callId === 'string') {
      delta(record(update.taskUpdate), JSON.stringify([parent, update.callId]));
      return;
    }
    const child = children.get(parent);
    if (update.type === 'text-delta' || update.type === 'thinking-delta') {
      const kind = update.type === 'text-delta' ? 'assistant_text' : 'reasoning_text';
      if (!parent) rootText(kind, update.text, false);
      if (child && typeof update.text === 'string') {
        if (child.step?.kind !== kind) {
          child.step = { kind, text: '' };
          child.steps.push(child.step);
        }
        child.step.text += update.text;
        lastText = update.text;
      }
    }
    if (child && ['thinking-completed', 'step-started', 'step-completed', 'tool-call-started', 'partial-tool-call'].includes(String(update.type))) delete child.step;
    if (['tool-call-started', 'partial-tool-call', 'tool-call-completed'].includes(String(update.type))) {
      const call = record(update.toolCall);
      tool(update.callId, call.type, record(call.args), record(call.result), parent, update.type === 'tool-call-completed');
    }
    if (update.type === 'shell-output-delta' && latestShell) {
      const output = record(update.event);
      const value = record(output.value);
      if (typeof value.data === 'string') {
        latestShell.text += value.data;
        lastText = value.data;
      }
      if (output.case === 'exit') {
        if (typeof value.code === 'number') latestShell.exitCode = value.code;
        if (typeof value.cwd === 'string') latestShell.cwd = value.cwd;
        if (typeof value.localExecutionTimeMs === 'number') latestShell.durationMs = value.localExecutionTimeMs;
      }
    }
    if (update.type === 'summary' && typeof update.summary === 'string') {
      summary = update.summary;
      lastText = summary;
    }
  }
  for (const row of rows) {
    const update = record(row.payload);
    if (row.source === 'delta') delta(update);
    if (row.source !== 'message') continue;
    if (update.type === 'assistant') {
      const content = record(update.message).content;
      if (Array.isArray(content)) for (const part of content) rootText('assistant_text', record(part).text, true);
    }
    if (update.type === 'thinking') rootText('reasoning_text', update.text, true);
    if (update.type === 'tool_call') tool(update.call_id, update.name, record(update.args), record(update.result), '',
      update.status === 'completed' || update.status === 'error');
  }
  return { root, shell, children, files, summary, lastText };
}

function assertPrefix(observed: AgentEvent[], prefix: ReturnType<typeof fromPrefix>, outcome: string) {
  const open = new Set<string>();
  const deltas = new Map<string, { kind: string; text: string }>();
  for (const event of observed) {
    if (event.type === 'item.started') {
      assert(!open.has(event.payload.itemId));
      open.add(event.payload.itemId);
    } else if (event.type === 'item.completed') {
      assert(open.delete(event.payload.itemId));
    } else if (event.type === 'content.delta') {
      assert(open.has(event.payload.itemId), 'content arrives before the item closes');
      const delta = deltas.get(event.payload.itemId) ?? { kind: event.payload.streamKind, text: '' };
      assert.equal(delta.kind, event.payload.streamKind);
      delta.text += event.payload.delta;
      deltas.set(event.payload.itemId, delta);
    }
  }
  assert.equal(open.size, 0);
  assert.equal(observed.at(-1)?.type, 'turn.completed');
  assert.equal(observed.find((event) => event.type === 'turn.completed')?.payload.outcome, outcome);

  const root = { assistant_text: '', reasoning_text: '' };
  const child = new Map<string, { index: number; kind: string; text: string }[]>();
  const commands: { command?: string; code?: number; cwd?: string; duration?: number; text: string; summary?: string }[] = [];
  const files: string[] = [];
  for (const event of observed) {
    if (event.type !== 'item.completed') continue;
    const { itemId } = event.payload;
    const delta = deltas.get(itemId);
    if (delta?.kind === 'assistant_text' || delta?.kind === 'reasoning_text') {
      const step = event.providerRefs?.itemId?.match(/:(?:native-)?step:(\d+)(?::continuation)?$/u);
      if (step) {
        const id = event.providerRefs?.conversationId ?? 'unidentified';
        const steps = child.get(id) ?? [];
        steps.push({ index: Number(step[1]), ...delta });
        child.set(id, steps);
      } else root[delta.kind] += delta.text;
    }
    if (delta?.kind === 'file_change_output') files.push(delta.text);
    if (event.payload.itemKind === 'command_execution') {
      const { commandSummary: command, workingPath: cwd, exitCode: code, durationMs: duration } = event.payload.details ?? {};
      commands.push({ command, code, cwd, duration, text: delta?.text ?? '', summary: event.payload.summary });
    }
  }
  assert.deepEqual(root, prefix.root);
  assert.deepEqual(files.sort(), [...prefix.files.values()].sort());
  assert.equal(commands.length, prefix.shell.size);
  for (const [actual, expected] of commands.map((command, index) => [command, [...prefix.shell.values()][index]!] as const)) {
    const cwd = expected.cwd === '/workspace' ? '.' : expected.cwd?.replace(/^\/workspace\//u, '');
    assert.deepEqual([actual.command, actual.code, actual.cwd, actual.duration, actual.text],
      [expected.command, expected.exitCode, cwd, expected.durationMs, expected.text]);
    if (expected.signal) assert(actual.summary?.includes(expected.signal));
  }
  assert.deepEqual([...child.entries()].map(([id, steps]) => [id, steps.sort((a, b) => a.index - b.index).map(({ kind, text }) => ({ kind, text }))]).sort(),
    [...prefix.children.values()].flatMap(({ agentId, steps }) => steps.some(({ text }) => text)
      ? [[agentId ?? 'unidentified', steps.filter(({ text }) => text)]] : []).sort());
  if (prefix.summary !== undefined) {
    const item = observed.find((event) => event.type === 'item.completed' && event.payload.itemKind === 'context_compaction');
    assert(item?.type === 'item.completed');
    assert.equal(item.payload.summary, prefix.summary);
  }
}

const shellAndChildCut = {
  ...compatibility,
  origin: 'synthetic shell exit fields, terminal warning and foreground child without a snapshot',
  rows: [
    { source: 'delta', payload: { type: 'tool-call-started', callId: 'sh', modelCallId: 'model', toolCall: { type: 'shell', args: { command: 'printf pending' } } } },
    { source: 'delta', payload: { type: 'shell-output-delta', event: { case: 'stderr', value: { data: 'stderr first\n' } } } },
    { source: 'delta', payload: { type: 'shell-output-delta', event: { case: 'stdout', value: { data: 'pending output' } } } },
    { source: 'delta', payload: { type: 'shell-output-delta', event: { case: 'exit', value: {
      code: 7, cwd: '/workspace/subdir', localExecutionTimeMs: 47,
    } } } },
    { source: 'message', payload: { type: 'status', status: 'ERROR', message: 'Native executor detail',
      agent_id: compatibility.agentId, run_id: compatibility.result.id } },
    { source: 'delta', payload: { type: 'tool-call-started', callId: 'bg', modelCallId: 'model', toolCall: { type: 'task',
      args: { description: 'Child', prompt: 'Read', agentId: 'child' } } } },
    { source: 'delta', payload: { type: 'tool-call-delta', callId: 'bg', modelCallId: 'model',
      taskUpdate: { type: 'thinking-delta', text: 'The' } } },
    { source: 'delta', payload: { type: 'tool-call-completed', callId: 'bg', modelCallId: 'model', toolCall: { type: 'task',
      args: { description: 'Child', prompt: 'Read', agentId: 'child' },
      result: { status: 'success', value: { agentId: 'child', isBackground: false, backgroundReason: 'unspecified' } } } } },
  ] satisfies CursorSdkFixtureRow[],
} satisfies CursorFixture;

const foregroundSnapshotCut: CursorFixture = {
  ...shellAndChildCut,
  origin: 'synthetic foreground Task snapshot and pending shell channels',
  rows: shellAndChildCut.rows.map((row, index) => {
    if (index !== shellAndChildCut.rows.length - 1 || row.source !== 'delta' || row.payload.type !== 'tool-call-completed'
      || row.payload.toolCall.type !== 'task' || row.payload.toolCall.result?.status !== 'success') return row;
    const { payload } = row;
    return { ...row, payload: { ...payload, toolCall: { ...payload.toolCall, result: {
      status: 'success', value: { ...row.payload.toolCall.result.value, conversationSteps: [{ thinkingMessage: { text: 'The' } }] },
    } } } } satisfies CursorSdkFixtureRow;
  }),
};

const shellHeldChannels = {
  ...compatibility,
  origin: 'synthetic shell channels retaining interleaved credential prefixes',
  rows: [
    { source: 'delta', payload: { type: 'tool-call-started', callId: 'sh', modelCallId: 'model',
      toolCall: { type: 'shell', args: { command: 'printf pending' } } } },
    ...([['stdout', 'zero '], ['stderr', 'B'], ['stdout', 'A'], ['stderr', 'C'], ['stdout', 'D']] as const)
      .map(([channel, data]): CursorSdkFixtureRow => ({ source: 'delta', payload: {
        type: 'shell-output-delta', event: { case: channel, value: { data } },
      } })),
  ],
} satisfies CursorFixture;

const laggingSnapshots = (['delta', 'message'] as const).flatMap((source) => (['shell', 'task'] as const).map((kind) => {
  const callId = `lagging-${kind}`;
  const modelCallId = 'model';
  const context = { agent_id: compatibility.agentId, run_id: compatibility.result.id };
  const shellArgs = { command: 'printf fixture' };
  const taskArgs = { description: 'Child', prompt: 'Read', agentId: 'lagging-child' };
  const toolCall = kind === 'shell' ? { type: kind, args: shellArgs } : { type: kind, args: taskArgs };
  const value = kind === 'shell' ? { stdout: 'one\n', stderr: '', exitCode: 0, signal: '', executionTime: 1 }
    : { conversationSteps: [{ assistantMessage: { text: 'Hello ' } }], isBackground: false, backgroundReason: 'unspecified' as const };
  const result = { status: 'success' as const, value };
  const shellSnapshot = { status: 'success' as const, value: { stdout: 'one\n', stderr: '', exitCode: 0, signal: '', executionTime: 1 } };
  const childSnapshot = { status: 'success' as const, value: { conversationSteps: [{ assistantMessage: { text: 'Hello ' } }],
    isBackground: false, backgroundReason: 'unspecified' as const } };
  const rows: CursorSdkFixtureRow[] = [
    { source: 'delta', payload: { type: 'tool-call-started', callId, modelCallId, toolCall } },
    ...(kind === 'shell' ? ['one\n', 'two\n'].map((data): CursorSdkFixtureRow => ({
      source: 'delta', payload: { type: 'shell-output-delta', event: { case: 'stdout', value: { data } } },
    })) : ['Hello ', 'world'].map((text): CursorSdkFixtureRow => ({
      source: 'delta', payload: { type: 'tool-call-delta', callId, modelCallId, taskUpdate: { type: 'text-delta', text } },
    }))),
    source === 'message' ? { source, payload: { ...context, type: 'tool_call', call_id: callId, name: kind,
      status: 'running', args: toolCall.args, result } } : { source, payload: { type: 'partial-tool-call', callId, modelCallId,
      toolCall: kind === 'shell' ? { type: kind, args: shellArgs, result: shellSnapshot }
        : { type: kind, args: taskArgs, result: childSnapshot } } },
    { source: 'message', payload: { ...context, type: 'tool_call', call_id: callId, name: kind, status: 'completed',
      args: toolCall.args, result: { status: 'success', value: kind === 'shell' ? { exitCode: 0 }
        : { isBackground: false, backgroundReason: 'unspecified' } } } },
  ];
  return { ...compatibility, origin: `synthetic lagging ${kind} running snapshot from ${source}`, rows } satisfies CursorFixture;
}));

for (const smallBound of [false, true]) test(
  `every recording prefix preserves pending native observations through every exit (${smallBound ? 'paused reader, eight items' : 'default'})`,
  { timeout: 180_000 }, async (t) => {
  const inherited = process.env.CURSOR_API_KEY;
  delete process.env.CURSOR_API_KEY;
  t.after(() => { if (inherited !== undefined) process.env.CURSOR_API_KEY = inherited; });
  const counts: number[] = [];
  for (const recording of [...recordings, shellAndChildCut, foregroundSnapshotCut, shellHeldChannels, ...laggingSnapshots]) {
    let cases = 0;
    for (let position = 0; position <= recording.rows.length; position++) {
      const rows = recording.rows.slice(0, position);
      const prefix = fromPrefix(rows);
      for (const ordered of [false, true]) for (const exit of exits) {
        const prefixes = recording === shellHeldChannels
          ? ['A-test-fake-prefix', 'B-test-fake-prefix', 'AD-test-fake-prefix', 'BC-test-fake-prefix']
          : [`${prefix.lastText?.at(-1) ?? 'C'}-fixture-cut-only-credential`];
        for (const keys of [[], prefixes]) {
          try {
            const output = await atCut(recording, rows, exit, ordered, keys, { smallBound });
            assertPrefix(output, prefix, exit === 'finish' ? 'completed' : exit === 'crash' ? 'failed' : 'canceled');
            if (recording.origin.includes('lagging task') && position === rows.length && position === recording.rows.length) {
              assert.equal(output.findLast((event) => event.type === 'collaboration.updated')?.payload.node.progress, 'Hello world');
            }
            if (rows.includes(shellAndChildCut.rows[4]!)) {
              assert(output.some((event) => event.type === 'runtime.warning' && event.payload.message === 'Native executor detail'));
            }
          } catch (cause) {
            throw new Error(`${recording.origin}, native cut ${position}, ${exit}, ordered=${ordered}, credentials=${keys.length}`, { cause });
          }
          cases++;
        }
      }
    }
    counts.push(cases);
    t.diagnostic(`${recording.origin}: ${cases} cuts`);
  }
  assert.deepEqual(counts, [1248, 408, 312, 312, 120, 264, 120, 168, 72, 24, 216, 216, 168, 144, 144, 144, 144]);
});

for (const smallBound of [false, true]) test(
  `two shell channels keep arrival order through every release path (${smallBound ? 'paused reader, eight items' : 'default'})`, async (t) => {
  const previous = process.env.CURSOR_API_KEY;
  delete process.env.CURSOR_API_KEY;
  t.after(() => { if (previous !== undefined) process.env.CURSOR_API_KEY = previous; });
  const counts: number[] = [];
  for (const earlier of ['stderr', 'stdout'] as const) {
    const later = earlier === 'stderr' ? 'stdout' : 'stderr';
    const values = { stderr: 'B', stdout: 'C' };
    const command = { callId: 'ordered-pending-shell', modelCallId: 'model' };
    const args = { command: 'printf fixture' };
    const start = { source: 'delta', payload: { ...command, type: 'tool-call-started', toolCall: { type: 'shell', args } } } satisfies CursorSdkFixtureRow;
    const delta = (channel: typeof earlier, data: string): CursorSdkFixtureRow => ({
      source: 'delta', payload: { type: 'shell-output-delta', event: { case: channel, value: { data } } },
    });
    const outcome = (channel?: typeof earlier) => ({ status: 'success' as const, value: {
      ...values, ...(channel ? { [channel]: values[channel] + '!' } : {}), exitCode: 0, signal: '', executionTime: 1,
    } });
    const completion = (channel?: typeof earlier): CursorSdkFixtureRow => ({
      source: 'delta', payload: { ...command, type: 'tool-call-completed', toolCall: { type: 'shell', args, result: outcome(channel) } },
    });
    const snapshot = (channel: typeof earlier): CursorSdkFixtureRow => ({ source: 'message', payload: {
      type: 'tool_call', name: 'shell', status: 'running', call_id: command.callId, agent_id: compatibility.agentId,
      run_id: compatibility.result.id, args, result: outcome(channel),
    } });
    const plans = [
      ...([later, earlier] as const).flatMap((channel) => [
        { release: `delta:${channel}`, suffix: [delta(channel, '!')], exit: 'finish' as const, added: '!' },
        { release: `running snapshot:${channel}`, suffix: [snapshot(channel)], exit: 'finish' as const, added: '!' },
        { release: `terminal snapshot:${channel}`, suffix: [completion(channel)], exit: 'finish' as const, added: '!' },
      ]),
      { release: 'completion', suffix: [completion()], exit: 'finish', added: '' },
      ...exits.map((exit) => ({ release: 'teardown', suffix: [], exit, added: '' })),
    ] as const;
    let checked = 0;
    for (const ordered of [false, true]) for (const plan of plans) {
      const rows = [start, delta(earlier, values[earlier]), delta(later, values[later]), ...plan.suffix];
      const expected = values[earlier] + values[later] + plan.added;
      let baseline: { text: string; display: string } | undefined;
      for (const holds of [[], ['C-test-fake-prefix'], ['B-test-fake-prefix'], ['C-test-fake-prefix', 'B-test-fake-prefix']]) {
        const calls: string[] = [];
        const output = await atCut(compatibility, rows, plan.exit, ordered, holds, {
          smallBound,
          displayPolicy(text, context) { if (context.field === 'command_output') calls.push(text); return text; },
        });
        const published = output.flatMap((event) => event.type === 'content.delta' && event.payload.streamKind === 'command_output'
          ? [event.payload.delta] : []).join('');
        const actual = { text: published, display: calls.join('') };
        baseline ??= actual;
        const label = JSON.stringify({ earlier, ordered, release: plan.release, exit: plan.exit, holds });
        assert.deepEqual(baseline, { text: expected, display: expected }, label);
        assert.deepEqual(actual, baseline, label);
        checked++;
      }
    }
    counts.push(checked);
    t.diagnostic(`${earlier} first: ${checked} shell release cases`);
  }
  assert.deepEqual(counts, [104, 104]);
});

const task = { callId: 'cross-turn-cut', modelCallId: 'model' };
const args = { description: 'Observe', prompt: 'Observe', agentId: 'native-detached-cut' };
const content = (text: string, call = task) => ({ source: 'delta', payload: {
  ...call, type: 'tool-call-delta', taskUpdate: { type: 'text-delta', text },
} } satisfies CursorSdkFixtureRow);
type Handoff = 'before' | 'beforeSnapshot' | 'after';

function acceptsBackground(head: string, handoff: Handoff, call = task, child = args) {
  const handoffRow = { source: 'delta', payload: { ...call, type: 'tool-call-completed', toolCall: { type: 'task', args: child,
    result: { status: 'success', value: { agentId: child.agentId, isBackground: true,
      backgroundReason: handoff === 'before' ? 'userRequest' : handoff === 'beforeSnapshot' ? 'queuedFollowUp' : 'agentRequest',
      ...(handoff === 'beforeSnapshot' ? { conversationSteps: [{ assistantMessage: { text: head } }] } : {}),
    } },
  } } } satisfies CursorSdkFixtureRow;
  return [
    { source: 'delta', payload: { ...call, type: 'tool-call-started', toolCall: { type: 'task', args: child } } },
    ...(handoff === 'after' ? [handoffRow, content(head, call)] : [content(head, call), handoffRow]),
  ] satisfies CursorSdkFixtureRow[];
}

function resumedTask(text: string, original = task, child = args) {
  const call = { ...original, callId: original.callId + ':resume' };
  const resume = { description: 'Resume', prompt: 'Continue', resume: child.agentId };
  return {
    start: { source: 'delta', payload: { ...call, type: 'tool-call-started', toolCall: { type: 'task', args: resume } } },
    end: { source: 'delta', payload: { ...call, type: 'tool-call-completed', toolCall: { type: 'task', args: resume,
      result: { status: 'success', value: { agentId: child.agentId, isBackground: false, backgroundReason: 'unspecified',
        conversationSteps: [{ assistantMessage: { text } }],
      } },
    } } },
  } satisfies Record<string, CursorSdkFixtureRow>;
}

function detachedResult(output: AgentEvent[], agentId = args.agentId) {
  const child = output.filter((event) => event.providerRefs?.conversationId === agentId);
  return {
    text: child.flatMap((event) => event.type === 'content.delta' ? [event.payload.delta] : []).join(''),
    closed: child.flatMap((event) => event.type === 'item.completed' && event.payload.itemKind === 'assistant_message'
      ? [{ id: event.payload.itemId, ref: event.providerRefs?.itemId }] : []),
  };
}

function assertContinuation({ closed }: ReturnType<typeof detachedResult>) {
  assert.equal(closed.length, 2);
  assert.notEqual(closed[0]?.id, closed[1]?.id);
  assert.match(closed[0]?.ref ?? '', /:step:1$/u);
  assert.equal(closed[1]?.ref, closed[0]?.ref + ':continuation');
}

test('a paused reader backpressures native callbacks and leaves interrupt and close available', { timeout: 10_000 }, async () => {
  const rows = Array.from({ length: 24 }, (_, index) => ({
    source: 'delta' as const, payload: { type: 'text-delta' as const, text: `${index},` },
  }));
  for (const ordered of [false, true]) for (const action of ['resume', 'interrupt', 'close'] as const) {
    const sdk = createScriptedCursorSdk({ ...compatibility, rows, result: { id: compatibility.result.id, status: 'finished' } }, { ordered });
    const instance = await createCursorProviderDriver({ sdk: async () => sdk, limits: smallQueue,
      settingSources: [] }).materialize(definition);
    try {
      const session = await instance.adapter.createSession(sessionInput);
      const entered = Promise.withResolvers<void>();
      const execution = session.startTurn({ ...turn, onProviderExecutionStarted: entered.resolve });
      await entered.promise;
      await pausedReader();
      const pausedAt = sdk.calls.wire.length;
      assert(pausedAt > 0 && pausedAt < rows.length, `${ordered}: SDK should be waiting on the paused reader`);
      await pausedReader();
      assert.equal(sdk.calls.wire.length, pausedAt);
      if (action === 'interrupt') {
        assert(session.interruption.kind === 'supported');
        assert.deepEqual(await session.interruption.interruptTurn({ turnId: turn.turnId, reason: 'user_requested' }), { status: 'canceled' });
      } else if (action === 'close') await session.close({ reason: 'other' });
      const output = events(await collect(execution.outputs));
      const observed = output.flatMap((event) => event.type === 'content.delta' ? [event.payload.delta] : []).join('');
      assert.equal(observed, rows.slice(0, action === 'resume' ? rows.length : pausedAt).map((row) => row.payload.text).join(''));
      assert.equal(output.findLast((event) => event.type === 'turn.completed')?.payload.outcome,
        action === 'resume' ? 'completed' : 'canceled');
    } finally { await instance.dispose(); }
  }
});

test('idle callbacks wait at capacity and all reach the guard on resume or close', { timeout: 10_000 }, async () => {
  for (const ordered of [false, true]) for (const idlePressure of ['resume', 'close'] as const) {
    const native = 'A'.repeat(128) + (idlePressure === 'close' ? 'B' : '!');
    const fragments: string[] = [];
    const output = await atCut(compatibility, [], 'finish', ordered, ['B-test-fake-prefix'], {
      preceding: acceptsBackground('Result: ', 'after'), idle: Array.from(native, (text) => content(text).payload),
      idlePressure, smallBound: true,
      displayPolicy(value, { field }) { if (field === 'task.progress') fragments.push(value); return value; },
    });
    if (idlePressure === 'resume') assert.equal(detachedResult(output).text, 'Result: ' + native);
    assert.equal(fragments.join(''), 'Result: ' + native);
  }
});

for (const [label, stdout] of [['many fragments', [...'CDEFGHI']], ['one large fragment', ['x'.repeat(40_000)]]] as const) test(
  `shell release waits for output slots and preserves ${label}`, { timeout: 10_000 }, async () => {
  const call = { callId: 'capacity-shell', modelCallId: 'model' };
  const delta = (channel: 'stdout' | 'stderr', data: string): CursorSdkFixtureRow => ({
    source: 'delta', payload: { type: 'shell-output-delta', event: { case: channel, value: { data } } },
  });
  for (const ordered of [false, true]) for (const action of ['resume', 'interrupt', 'close'] as const) {
    const rows: CursorSdkFixtureRow[] = [
      { source: 'delta', payload: { ...call, type: 'tool-call-started', toolCall: { type: 'shell', args: { command: 'printf fixture' } } } },
      delta('stderr', 'B'), ...stdout.map((part) => delta('stdout', part)), delta('stderr', '!'),
    ];
    const sdk = createScriptedCursorSdk({ ...compatibility, rows, result: { id: compatibility.result.id, status: 'finished' } }, { ordered });
    const instance = await createCursorProviderDriver({ sdk: async () => sdk, limits: smallQueue,
      settingSources: [], extraSecretValues: ['B-test-fake-prefix'] }).materialize(definition);
    try {
      const session = await instance.adapter.createSession(sessionInput);
      const entered = Promise.withResolvers<void>();
      const execution = session.startTurn({ ...turn, onProviderExecutionStarted: entered.resolve });
      await entered.promise;
      await pausedReader();
      assert.equal(sdk.calls.wire.length, rows.length, 'the hold-clearing callback entered the provider');
      if (action === 'interrupt') {
        assert(session.interruption.kind === 'supported');
        assert.deepEqual(await session.interruption.interruptTurn({ turnId: turn.turnId, reason: 'user_requested' }), { status: 'canceled' });
      } else if (action === 'close') await session.close({ reason: 'other' });
      const output = events(await collect(execution.outputs));
      const text = output.flatMap((event) => event.type === 'content.delta' && event.payload.streamKind === 'command_output'
        ? [event.payload.delta] : []).join('');
      const expected = 'B' + stdout.join('') + '!';
      assert.equal(text.length, expected.length);
      assert(text === expected, 'every accepted shell fragment must be published in native order');
      assert.equal(output.findLast((event) => event.type === 'turn.completed')?.payload.outcome,
        action === 'resume' ? 'completed' : 'canceled');
    } finally { await instance.dispose(); }
  }
});

test('a shell ordering hold at capacity cannot fail or cancel the native run', { timeout: 15_000 }, async () => {
  const call = { callId: 'held-shell', modelCallId: 'model' };
  const delta = (channel: 'stdout' | 'stderr', data: string): CursorSdkFixtureRow => ({
    source: 'delta', payload: { type: 'shell-output-delta', event: { case: channel, value: { data } } },
  });
  const stdout = 'build t';
  let comparisons = 0;
  for (const ordered of [false, true]) for (const size of ['items', 'bytes'] as const) {
    const stderr = Array.from({ length: size === 'items' ? 4_100 : 40 },
      (_, i) => size === 'items' ? `warning ${i}\n` : String(i).padEnd(999, 'x') + '\n');
    const args = { command: 'printf fixture' };
    const rows: CursorSdkFixtureRow[] = [
      { source: 'delta', payload: { ...call, type: 'tool-call-started', toolCall: { type: 'shell', args } } },
      delta('stdout', stdout), ...stderr.map((chunk) => delta('stderr', chunk)),
      { source: 'delta', payload: { ...call, type: 'tool-call-completed', toolCall: { type: 'shell', args,
        result: { status: 'success', value: { stdout, stderr: stderr.join(''), exitCode: 0, signal: '', executionTime: 1 } },
      } } },
    ];
    async function run(credential: boolean) {
      const sdk = createScriptedCursorSdk({ ...compatibility, rows, result: { id: compatibility.result.id, status: 'finished' } }, { ordered });
      const diagnostics: string[] = [];
      const projected: string[] = [];
      return withCredentialOptions('none', sdk, async (options) => {
        const instance = await createCursorProviderDriver(options).materialize(definition);
        try {
          const session = await instance.adapter.createSession(sessionInput);
          const output = events(await collect(session.startTurn(turn).outputs));
          assert.equal(output.findLast((event) => event.type === 'turn.completed')?.payload.outcome, 'completed');
          assert(!sdk.calls.effects.includes('cancel'), 'the provider must not cancel a run for a display hold');
          assert.deepEqual(sdk.calls.wire, rows);
          const text = output.flatMap((event) => event.type === 'content.delta' && event.payload.streamKind === 'command_output'
            ? [event.payload.delta] : []).join('');
          assert.equal(projected.join(''), text);
          return { text, diagnostics };
        } finally { await instance.dispose(); }
      }, {
        credentials: credential ? { apiKey: 'test-value-0000-review-only-placeholder' } : 'harness-login',
        ...(size === 'bytes' ? { limits: { maximumQueuedBytes: 64 * 1024 } } : {}),
        onDiagnostic: ({ reasonCode }) => diagnostics.push(reasonCode),
        displayPolicy(value, { field }) { if (field === 'command_output') projected.push(value); return value; },
      });
    }
    const guarded = await run(true);
    const baseline = await run(false);
    assert.deepEqual(baseline, { text: stdout + stderr.join(''), diagnostics: [] });
    assert.equal(guarded.text.length, baseline.text.length);
    assert(guarded.text.indexOf('t', 6) > 6, 'the held character must move behind the released channel');
    const withoutHeldCharacter = guarded.text.slice(0, 6) + guarded.text.slice(6).replace('t', '');
    assert(withoutHeldCharacter === 'build ' + stderr.join(''), 'only the held character may move');
    assert.deepEqual(guarded.diagnostics, ['cursor_shell_order_relaxed']);
    comparisons++;
  }
  assert.equal(comparisons, 4);
});

test('native reconciliation and attribution capacity do not cancel the turn', async () => {
  const child = { callId: 'child-attribution', modelCallId: 'model' };
  const args = { description: 'Inspect', prompt: 'Inspect' };
  const agentId = 'native-attribution';
  const messageIds = { agent_id: agentId, run_id: compatibility.result.id };
  const text = (index: number) => `line ${index}\n`;
  const callbacks = Array.from({ length: 9 }, (_, i) =>
    ({ source: 'delta', payload: { type: 'text-delta', text: text(i) } }) satisfies CursorSdkFixtureRow);
  const mirrors = callbacks.map((_, i) => ({
    source: 'message', payload: { ...messageIds, type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'text', text: text(i) }] } },
  } as const satisfies CursorSdkFixtureRow));
  const childText = Array.from({ length: 1_025 }, (_, i) => ({
    source: 'delta', payload: { ...child, type: 'tool-call-delta', taskUpdate: { type: 'text-delta', text: text(i) } },
  } as const satisfies CursorSdkFixtureRow));
  const standaloneText = childText.map((_, i) => ({
    source: 'message', payload: { ...messageIds, type: 'task', text: text(i) },
  } as const satisfies CursorSdkFixtureRow));
  const scenarios = [
    { rows: [...callbacks, ...mirrors], count: callbacks.length, limits: smallQueue, provisional: false, child: false },
    { rows: [
      { source: 'delta', payload: { ...child, type: 'tool-call-started', toolCall: { type: 'task', args } } },
      ...childText,
      { source: 'delta', payload: { ...child, type: 'tool-call-completed', toolCall: { type: 'task', args,
        result: { status: 'success', value: { agentId, isBackground: false, backgroundReason: 'unspecified' } },
      } } },
    ] satisfies CursorSdkFixtureRow[], count: childText.length, provisional: false, child: true },
    { rows: standaloneText, count: standaloneText.length, provisional: true, child: true },
  ];
  for (const scenario of scenarios) {
    const sdk = createScriptedCursorSdk({ ...compatibility, recordedStream: true, rows: scenario.rows,
      result: { id: compatibility.result.id, status: 'finished' } }, { ordered: true });
    const diagnostics: string[] = [];
    await withCredentialOptions('none', sdk, async (options) => {
      const instance = await createCursorProviderDriver(options).materialize(definition);
      try {
        const session = await instance.adapter.createSession(sessionInput);
        const output = events(await collect(session.startTurn(turn).outputs));
        const deltas = output.flatMap((event) =>
          event.type === 'content.delta' && event.payload.streamKind === 'assistant_text' ? [event] : []);
        assert(deltas.map(({ payload }) => payload.delta).join('') === Array.from({ length: scenario.count }, (_, i) => text(i)).join(''));
        if (scenario.child) {
          assert.equal(output.findLast((event) => event.type === 'collaboration.updated')?.providerRefs?.conversationId, agentId);
        }
        assert.equal(output.findLast((event) => event.type === 'turn.completed')?.payload.outcome, 'completed');
        assert(!sdk.calls.effects.includes('cancel'));
        assert.deepEqual(sdk.calls.wire, scenario.rows);
        assert.equal(diagnostics.filter((reason) => reason === 'cursor_task_identity_provisional').length, Number(scenario.provisional));
      } finally { await instance.dispose(); }
    }, { ...(scenario.limits ? { limits: scenario.limits } : {}), onDiagnostic: ({ reasonCode }) => diagnostics.push(reasonCode) });
  }
  assert.equal(scenarios.length, 3);
});

const deliveryPoints = ['startup observer', 'idle', 'before first event', 'between events',
  'before child terminal', 'before turn terminal', 'during close'] as const;

async function arrivalTrace({
  point, source, background, snapshot, exit, ordered, smallBound,
}: {
  point: typeof deliveryPoints[number]; source: 'callback' | 'stream'; background: boolean; snapshot: boolean;
  exit: Exit; ordered: boolean; smallBound: boolean;
}, detached: boolean) {
  const resume = resumedTask('head late text snapshot').end.payload;
  const value = { ...resume.toolCall.result.value, isBackground: background,
    backgroundReason: background ? 'queuedFollowUp' as const : 'unspecified' as const };
  if (!snapshot) Reflect.deleteProperty(value, 'conversationSteps');
  const result = { status: 'success' as const, value };
  const terminal = { ...resume, toolCall: { ...resume.toolCall, result } } satisfies InteractionUpdate;
  const context = { agent_id: compatibility.agentId, run_id: compatibility.result.id };
  const terminalMirror = { ...context, type: 'tool_call', call_id: resume.callId, name: 'task', status: 'completed',
    args: resume.toolCall.args, result } satisfies SDKMessage;
  const sdk = createScriptedCursorSdk({ ...compatibility, rows: acceptsBackground('head ', 'before'),
    result: { id: compatibility.result.id, status: 'finished' } }, { ordered });
  let former: SendOptions['onDelta'];
  let current: SendOptions['onDelta'];
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const settled = Promise.withResolvers<RunResult>();
  const nativeClosures = ['cancel', 'close', 'dispose', 'interrupt'].includes(exit);
  const terminalAtEnd = point === 'before turn terminal' || point === 'during close';
  const terminalBeforeMirror = detached && ordered && source === 'stream' && point === 'before child terminal';
  let deliveries = 0;
  const callbacks: Promise<void>[] = [];
  async function deliver(at: typeof point) {
    if (point !== at) return;
    const callback = detached ? former : current;
    assert(callback);
    // Admit both native observations at the fixture's injection point.
    // Their acknowledgements may independently wait for the reader.
    await Promise.all(['late ', 'text'].map(async (text) => {
      await callback({ update: content(text).payload });
      deliveries++;
    }));
  }
  async function* parent(text: string) {
    await current?.({ update: { type: 'text-delta', text } });
    if (ordered && text === 'first') await deliver('between events');
    if (terminalBeforeMirror && text === 'second') {
      await deliver('before child terminal');
      yield* childTerminal();
    }
    if (ordered) yield { ...context, type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } } satisfies SDKMessage;
  }
  async function* childTerminal() {
    if (source === 'callback') await current?.({ update: terminal });
    if (source === 'stream' || ordered) yield terminalMirror;
  }
  const fullSdk = { ...sdk, Agent: { ...sdk.Agent, async create(...options: Parameters<typeof sdk.Agent.create>) {
    const agent = await sdk.Agent.create(...options);
    return { ...agent, async send(...input: Parameters<typeof agent.send>) {
      if (former === undefined) {
        former = input[1]?.onDelta;
        assert(former);
        return agent.send(...input);
      }
      current = input[1]?.onDelta;
      if (!detached) { await deliver('idle'); await deliver('startup observer'); }
      return {
        supports: () => ordered,
        async *stream() {
          try {
            await deliver('before first event');
            yield* parent('first');
            if (!ordered) await deliver('between events');
            yield* parent('second');
            if (!terminalAtEnd && !terminalBeforeMirror) {
              await deliver('before child terminal');
              yield* childTerminal();
            }
            entered.resolve();
            await release.promise;
            await deliver('before turn terminal');
            if (!nativeClosures) await deliver('during close');
            if (terminalAtEnd) yield* childTerminal();
            await current?.({ update: { type: 'turn-ended' } });
          } finally {
            settled.resolve({ id: compatibility.result.id,
              ...(exit === 'crash' ? { status: 'error', error: { code: 'fixture_exit', message: 'Executor ended.' } }
                : { status: exit === 'finish' ? 'finished' : 'cancelled' }),
            });
          }
        },
        wait: () => settled.promise,
        async cancel() {
          await deliver('during close');
          release.resolve();
        },
      };
    } };
  } } };
  const driver = createCursorProviderDriver({ credentials: 'harness-login', sdk: async () => fullSdk,
    ...(smallBound ? { limits: smallQueue } : {}) });
  const instance = await driver.materialize(definition);
  try {
    const session = await instance.adapter.createSession(sessionInput);
    await collect(session.startTurn({ ...turn, turnId: parseAgentTurnId('turn:arrival-previous') }).outputs);
    if (detached) await deliver('idle');
    const abort = new AbortController();
    const execution = session.startTurn({ ...turn, signal: abort.signal, onProviderExecutionStarted() {
      if (detached && point === 'startup observer') callbacks.push(deliver('startup observer'));
    } });
    if (smallBound) await pausedReader();
    const received: AgentEvent[] = [];
    const output = (async () => {
      for await (const row of execution.outputs) if (row.kind === 'event') received.push(row.event);
    })();
    try {
      await Promise.race([entered.promise, output.then(() => { throw new Error('turn finished before the native exit'); })]);
      let control: Promise<unknown> | undefined;
      if (exit === 'close') control = Promise.resolve(session.close({ reason: 'other' }));
      else if (exit === 'dispose') control = Promise.resolve(instance.dispose());
      else if (exit === 'interrupt') {
        assert(session.interruption.kind === 'supported');
        control = Promise.resolve(session.interruption.interruptTurn({ turnId: turn.turnId, reason: 'user_requested' }));
      } else if (exit === 'cancel') {
        const departed = assert.rejects(output, { name: 'AbortError' });
        abort.abort();
        await departed;
        assert.equal(received.some(event => event.type === 'turn.completed'), false);
        await session.close({ reason: 'other' });
        await Promise.all(callbacks);
        assert.equal(deliveries, 2);
        return [...received.flatMap(event => event.type === 'content.delta' ? [event.payload.delta] : []), 'AbortError'];
      }
      else release.resolve();
      await output;
      await control;
      await Promise.all(callbacks);
      assert.equal(deliveries, 2);
      return received.flatMap((event) => {
        if (event.type === 'content.delta') return [event.payload.delta];
        if (event.type === 'item.completed' && event.payload.itemKind === 'collaboration_tool_call') return ['child result'];
        if (event.type === 'turn.completed') return [event.payload.outcome];
        return [];
      });
    } finally { release.resolve(); }
  } finally { await instance.dispose(); }
}

for (const smallBound of [false, true]) test(
  `detached callbacks join native arrival order at every lifecycle boundary (${smallBound ? 'paused reader, eight items' : 'default'})`, async (t) => {
  const counts: number[] = [];
  let publishedBeforeAbort = 0;
  for (const point of deliveryPoints) {
    let checked = 0;
    for (const source of ['callback', 'stream'] as const) for (const background of [false, true]) for (const snapshot of [false, true]) {
      for (const exit of exits) for (const ordered of [false, true]) {
        const scenario = { point, source, background, snapshot, exit, ordered, smallBound };
        const baseline = await arrivalTrace(scenario, false);
        const text = ['first', 'second'];
        const position = ['before child terminal', 'before turn terminal', 'during close'].includes(point) ? 2 : point === 'between events' ? 1 : 0;
        text.splice(position, 0, 'late ', 'text');
        const deltas = [...text, ...(snapshot ? [' snapshot'] : [])];
        const label = JSON.stringify(scenario);
        const detached = await arrivalTrace(scenario, true);
        if (exit === 'cancel') {
          for (const output of [baseline, detached]) {
            const published = output.slice(0, -1);
            assert.equal(output.at(-1), 'AbortError', label);
            assert.deepEqual(published, deltas.slice(0, published.length), label);
            if (published.length) publishedBeforeAbort++;
          }
        } else {
          assert.deepEqual(baseline, [...deltas, 'child result', exit === 'finish' ? 'completed' : exit === 'crash' ? 'failed' : 'canceled'], label);
          assert.deepEqual(detached, baseline, label);
        }
        checked++;
      }
    }
    counts.push(checked);
    t.diagnostic(`${point}: ${checked} ingress pairs`);
  }
  assert.deepEqual(counts, [96, 96, 96, 96, 96, 96, 96]);
  if (!smallBound) assert(publishedBeforeAbort > 0, 'The default-bound matrix observed text before caller departure.');
});

test('immediate close drains accepted idle updates before the next native send', async () => {
  const output = await atCut(compatibility, [], 'close', true, [], {
    preceding: acceptsBackground('An earlier step. ', 'after'), idle: [content('late text').payload], immediate: true,
  });
  const observed = detachedResult(output);
  assert.equal(observed.text, 'An earlier step. late text');
  assertContinuation(observed);
});

type DetachedDelivery = {
  readonly kind: 'stream' | 'snapshot' | 'queued' | 'queuedSnapshot' | 'mixedOriginal' | 'mixedResume' | 'mixedHandoff';
  readonly immediate?: true;
};
type DetachedSample = { readonly name: string; readonly head: string; readonly late: string; readonly tail: string };

function sample(token: string, split: number, delivery: DetachedDelivery, name: string): DetachedSample {
  const position = delivery.kind === 'mixedOriginal' || delivery.kind === 'mixedResume' ? 0 : split;
  const boundary = delivery.kind === 'mixedHandoff' ? split + 1 : split;
  return {
    name: name + ':' + split,
    head: 'Result: ' + token.slice(0, position),
    late: token.slice(position, boundary),
    tail: token.slice(boundary) + ' done',
  };
}

async function observeDetached(samples: readonly DetachedSample[], handoff: Handoff, exit: Exit, ordered: boolean,
  delivery: DetachedDelivery, credentialRoute: Route | 'none') {
  const preceding: CursorSdkFixtureRow[] = [];
  const idle: InteractionUpdate[] = [];
  const lateOnSend: InteractionUpdate[] = [];
  const rows: CursorSdkFixtureRow[] = [];
  for (const { name, head, late, tail } of samples) {
    const call = { ...task, callId: task.callId + ':' + name };
    const child = { ...args, agentId: args.agentId + ':' + name };
    preceding.push(...acceptsBackground(head, handoff, call, child));
    switch (delivery.kind) {
      case 'stream': rows.push(content(tail, call)); break;
      case 'snapshot': {
        const resume = resumedTask(head + tail, call, child);
        rows.push(resume.start, resume.end);
        break;
      }
      case 'queued': idle.push(content(tail, call).payload); break;
      case 'queuedSnapshot': idle.push(resumedTask(head + tail, call, child).end.payload); break;
      case 'mixedOriginal':
      case 'mixedHandoff':
        lateOnSend.push(content(late, call).payload);
        rows.push(content(tail, call));
        break;
      case 'mixedResume': {
        const resume = resumedTask(head + late + tail, call, child);
        lateOnSend.push(content(late, call).payload);
        rows.push(resume.start, content(tail, { ...call, callId: resume.start.payload.callId }));
        break;
      }
    }
  }
  let credentialReachedPolicy = false;
  const output = await atCut(compatibility, rows, exit, ordered, [], {
    preceding, idle, lateOnSend, credentialRoute, ...(delivery.immediate ? { immediate: true } : {}),
    displayPolicy(text) {
      credentialReachedPolicy ||= text.includes(fakeKey);
      return text;
    },
  });
  if (credentialRoute !== 'none') {
    assert(!credentialReachedPolicy, 'a planted credential reached the display policy');
    assert(!JSON.stringify(output).includes(fakeKey), 'a planted credential reached a public event');
  }
  const byChild = Map.groupBy(output, (event) => event.providerRefs?.conversationId);
  return samples.map(({ name }) => {
    const agentId = parseAgentProviderConversationId(args.agentId + ':' + name);
    return detachedResult(byChild.get(agentId) ?? [], agentId);
  });
}

for (const handoff of ['before', 'beforeSnapshot', 'after'] as const) {
  test(`detached step cuts compare same-step text across turn-scoped continuation items (${handoff})`, async (t) => {
    const counts = Object.fromEntries(routes.map((route) => [route, 0])) as Record<Route, number>;
    const mixed = Object.fromEntries(routes.map((route) => [route, 0])) as Record<Route, number>;
    // Each member of a recording owns its own child, transcript position and
    // continuation. Grouping independent splits avoids repeating session setup.
    const splits = Array.from({ length: fakeKey.length - 1 }, (_, index) => index + 1);
    for (const ordered of [false, true]) for (const exit of exits) {
      const early = ['cancel', 'interrupt', 'close', 'dispose'].includes(exit);
      const deliveries: DetachedDelivery[] = [
        { kind: 'mixedOriginal' }, { kind: 'mixedResume' },
        ...(handoff === 'after' ? [] : [{ kind: 'mixedHandoff' } as const]),
        { kind: 'stream' }, { kind: 'snapshot' }, { kind: 'queued' }, { kind: 'queuedSnapshot' },
        ...(early ? [{ kind: 'queued', immediate: true }, { kind: 'queuedSnapshot', immediate: true }] as const : []),
      ];
      async function compare(delivery: DetachedDelivery, secrets: readonly DetachedSample[], twins: readonly DetachedSample[],
        expected: string) {
        const departed = exit === 'cancel' && delivery.immediate;
        const baseline = await observeDetached(secrets, handoff, exit, ordered, delivery, 'none');
        for (const [index, input] of secrets.entries()) {
          const observed = baseline[index]!;
          const label = JSON.stringify({ handoff, ordered, exit, delivery, sample: input.name, route: 'none' });
          assert.equal(observed.text, departed ? input.head : input.head + input.late + input.tail, label);
          if (departed) assert.equal(observed.closed.length, 1, label);
          else assertContinuation(observed);
        }
        for (const route of routes) {
          const observed = await observeDetached([...secrets, ...twins], handoff, exit, ordered, delivery, route);
          for (const [index, input] of secrets.entries()) {
            const key = observed[index]!;
            const twin = observed[index + secrets.length]!;
            const ordinaryInput = twins[index]!;
            const label = JSON.stringify({ handoff, ordered, exit, delivery, sample: input.name, route });
            if (departed) {
              assert.equal(key.closed.length, 1, label);
              assert.equal(twin.closed.length, 1, label);
              assert.equal(twin.text, ordinaryInput.head, label);
            } else {
              assert.equal(key.text, expected, label);
              assert.equal(twin.text, ordinaryInput.head + ordinaryInput.late + ordinaryInput.tail, label);
              assertContinuation(key);
              assertContinuation(twin);
            }
            counts[route]++;
            if (delivery.kind.startsWith('mixed')) mixed[route]++;
          }
        }
      }

      for (const delivery of deliveries) {
        await compare(delivery, splits.map((split) => sample(fakeKey, split, delivery, 'key')),
          splits.map((split) => sample(ordinary, split, delivery, 'plain')), 'Result: [REDACTED] done');
      }
      if (exit !== 'close' && exit !== 'dispose') continue;
      const cutSample = (token: string, name: string) => ({
        name, head: 'Result: ' + token.slice(0, 5), late: '', tail: token.slice(5, 7),
      });
      for (const delivery of deliveries.filter(({ kind }) => kind === 'stream' || kind === 'queued')) {
        await compare(delivery, [cutSample(fakeKey, 'cut-key')], [cutSample(ordinary, 'cut-plain')], 'Result: ' + fakeKey.slice(0, 7));
      }
    }
    const expected = handoff === 'after' ? 2740 : 3112;
    const expectedMixed = handoff === 'after' ? 744 : 1116;
    assert.deepEqual(Object.values(counts), Array(routes.length).fill(expected));
    assert.deepEqual(Object.values(mixed), Array(routes.length).fill(expectedMixed));
    t.diagnostic(`${handoff}: ${expected * routes.length} detached comparisons, ${expectedMixed * routes.length} mixed deliveries`);
  });
}

test('paid step position evidence keeps the first detached item joinable', async () => {
  const updates = capturedTurn.rows.flatMap((row) => row.source === 'delta' ? [row] : []);
  const start = updates.find(({ payload }) => payload.type === 'tool-call-started' && payload.toolCall.type === 'task');
  assert(start && start.payload.type === 'tool-call-started' && start.payload.toolCall.type === 'task');
  const { callId, toolCall } = start.payload;
  const agentId = toolCall.args.agentId;
  assert(agentId);
  const children = updates.slice(updates.indexOf(start) + 1).filter(({ payload }) => 'callId' in payload && payload.callId === callId);
  const cut = children.findIndex(({ payload }) => payload.type === 'tool-call-delta' && payload.taskUpdate.type === 'text-delta');
  assert(cut >= 0);
  // Synthetic detachment and cut, with the paid child bytes and late index intact.
  const handoff = { ...start.payload, type: 'tool-call-completed', toolCall: {
    ...toolCall, result: { status: 'success', value: { agentId, isBackground: true, backgroundReason: 'agentRequest' } },
  } } satisfies InteractionUpdate;
  const recording = { ...capturedTurn, recordedStream: false };
  const events = await atCut(recording, children.slice(cut + 1), 'finish', true, [], { preceding: [
    start, { source: 'delta', payload: handoff }, ...children.slice(0, cut + 1),
  ] });
  const ended = events.flatMap((event) => event.type === 'item.completed' && event.payload.itemKind === 'assistant_message'
    && event.providerRefs?.conversationId === agentId ? [event] : []);
  assert.equal(ended.length, 2);
  const first = ended[0]!.providerRefs?.itemId;
  const next = ended[1]!.providerRefs?.itemId;
  assert(first && next);
  assert.match(first, /:step:3$/u);
  assert.notEqual(ended[0]!.payload.itemId, ended[1]!.payload.itemId);
  assert.equal(next.replace(/:native-step:\d+/u, ''), first + ':continuation');
  assert.match(next, /:native-step:4/u);
  const nativeText = events.flatMap((event) => event.type === 'content.delta' && event.providerRefs?.conversationId === agentId
    && event.payload.streamKind === 'assistant_text' ? [event.payload.delta] : []).join('');
  assert.equal(nativeText, '**green**');
});
