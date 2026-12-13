// ------------------------------------------------------------------------------------------------
//                publication.test.ts - Whole-wire version tolerance and credential replay
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import type { AgentEvent } from '@agen-ai/agent-protocol';
import type { CursorFixture } from '../src/testing/index.js';
import { fakeKey } from './support.js';
import { compatibility, fixture } from './support/recordings.js';
import { routes } from './support/credentialRoutes.js';
import { ordinary, replay } from './support/credentialReplay.js';

const textDeltas = (observed: readonly AgentEvent[], kind: string) => observed.flatMap((event) =>
  event.type === 'content.delta' && event.payload.streamKind === kind ? [event.payload.delta] : []).join('');

test('display policy receives original whitespace and applies once to each streamed delta', async () => {
  const untouched = await replay(fixture.rows, undefined, 'option', fixture, true);
  const identity = await replay(fixture.rows, (value) => value, 'option', fixture, true);
  const wrap = await replay(fixture.rows, (value, context) => context.field === 'assistant_text' ? `<${value}>` : value, 'option', fixture, true);
  const rootText = (result: typeof untouched) => textDeltas(result.observed.filter((event) => !event.providerRefs?.conversationId), 'assistant_text');
  assert.equal(rootText(untouched), ', reports **green**.');
  assert.equal(rootText(identity), ', reports **green**.');
  assert.equal(rootText(wrap), '<,>< reports>< **><green><**.>');
});

for (const ordered of [false, true]) test(`multi-chunk credentials stay guarded in ${ordered ? 'ordered' : 'direct'} assistant, reasoning and shell output`, async () => {
  const streams = ['assistant_text', 'reasoning_text', 'command_output'] as const;
  for (const count of [2, 3, 4, fakeKey.length]) {
    const values = new Map<string, string>();
    const pieces = Array.from({ length: count }, (_, index) => [
      Math.floor(fakeKey.length * index / count), Math.floor(fakeKey.length * (index + 1) / count),
    ] as const);
    const rows = (secret: string): CursorFixture['rows'] => {
      const chunks = ['before ', ...pieces.map(([start, end]) => secret.slice(start, end)), ' after\n'];
      const args = { command: 'printf chunked-fixture' };
      return [
        ...chunks.map((text) => ({ source: 'delta' as const, payload: { type: 'text-delta', text } })),
        ...chunks.map((text) => ({ source: 'delta' as const, payload: { type: 'thinking-delta', text } })),
        { source: 'delta', payload: { type: 'tool-call-started', callId: 'shell-split', modelCallId: 'model',
          toolCall: { type: 'shell', args } } },
        ...chunks.map((data) => ({ source: 'delta' as const, payload: {
          type: 'shell-output-delta', event: { case: 'stdout', value: { data } },
        } })),
        { source: 'delta', payload: { type: 'tool-call-completed', callId: 'shell-split', modelCallId: 'model', toolCall: {
          type: 'shell', args, result: { status: 'success', value: {
            stdout: chunks.join(''), stderr: '', exitCode: 0, signal: '', executionTime: 1,
          } },
        } } },
      ];
    };
    for (const route of routes) {
      values.clear();
      const guarded = await replay(rows(fakeKey), (value, { field }) => {
        values.set(field, (values.get(field) ?? '') + value);
        return value;
      }, route, compatibility, ordered);
      const twin = await replay(rows(ordinary), undefined, route, compatibility, ordered);
      for (const stream of streams) {
        assert.equal(textDeltas(guarded.observed, stream), textDeltas(twin.observed, stream).replace(ordinary, '[REDACTED]'));
        assert.equal(values.get(stream), 'before [REDACTED] after\n');
      }
      assert(!JSON.stringify([...values]).includes(fakeKey));
      assert.deepEqual(guarded.writes, twin.writes);
    }
  }
});

test('split native child progress and nested shell output stay guarded across every route', async () => {
  for (const route of routes) {
    const child = { callId: 'task-split', modelCallId: 'parent-model' };
    const shell = { callId: 'child-shell', modelCallId: 'child-model' };
    const task = { description: 'Inspect safely', prompt: 'Check the fixture.', agentId: 'native-split-child' };
    const args = { command: 'echo nested fixture' };
    const rows = (value: string): CursorFixture['rows'] => {
      const pieces = [...value];
      return [
        { source: 'delta', payload: { ...child, type: 'tool-call-started', toolCall: { type: 'task', args: task } } },
        { source: 'delta', payload: { ...child, type: 'tool-call-delta', taskUpdate: {
          ...shell, type: 'tool-call-started', toolCall: { type: 'shell', args },
        } } },
        ...pieces.flatMap((text, index): CursorFixture['rows'][number][] => [
          { source: 'delta', payload: { ...child, type: 'tool-call-delta', taskUpdate: { type: 'text-delta', text } } },
          { source: 'delta', payload: { ...child, type: 'tool-call-delta', taskUpdate: {
            ...shell, type: 'partial-tool-call', toolCall: { type: 'shell', args, result: { status: 'success', value: {
              stdout: pieces.slice(0, index + 1).join(''), stderr: '', signal: '', executionTime: 1, exitCode: 0,
            } } },
          } } },
        ]),
        { source: 'delta', payload: { ...child, type: 'tool-call-delta', taskUpdate: {
          ...shell, type: 'tool-call-completed', toolCall: { type: 'shell', args, result: { status: 'success', value: {
            stdout: value, stderr: '', signal: '', executionTime: 1, exitCode: 0,
          } } },
        } } },
        { source: 'delta', payload: { ...child, type: 'tool-call-completed', toolCall: { type: 'task', args: task,
          result: { status: 'success', value: { isBackground: false, backgroundReason: 'unspecified' } },
        } } },
      ];
    };
    const log = new Map<string, string>();
    const guarded = await replay(rows(fakeKey), (text, { field }) => { log.set(field, (log.get(field) ?? '') + text); return text; }, route);
    const ordinaryReplay = await replay(rows(ordinary), undefined, route);
    assert.equal(textDeltas(guarded.observed, 'command_output'), '[REDACTED]');
    assert.equal(textDeltas(ordinaryReplay.observed, 'command_output'), ordinary);
    assert.equal(log.get('task.progress'), '[REDACTED]');
    assert.equal(log.get('command_output'), '[REDACTED]');
    const childProgress = (result: typeof guarded) => result.observed.findLast((event) =>
      event.type === 'collaboration.updated')?.payload.node.progress;
    assert.equal(childProgress(guarded), '[REDACTED]');
    assert.equal(childProgress(ordinaryReplay), ordinary);
    assert(!JSON.stringify([guarded.outputs, [...log]]).includes(fakeKey));
    assert.deepEqual(guarded.writes, ordinaryReplay.writes);
  }
});

for (const ordered of [false, true]) test(`shell snapshots continue only their own guarded channel in ${ordered ? 'ordered' : 'direct'} mode`, async () => {
  const call = { callId: 'sh', modelCallId: 'model' };
  const args = { command: 'printf fixture' };
  const counts: number[] = [];
  for (const channel of ['stdout', 'stderr'] as const) {
    const rows = (value: string, split: number): CursorFixture['rows'] => [
      { source: 'delta', payload: { ...call, type: 'tool-call-started', toolCall: { type: 'shell', args } } },
      { source: 'delta', payload: { type: 'shell-output-delta', event: {
        case: channel, value: { data: `e ${value.slice(0, split)}` },
      } } },
      { source: 'delta', payload: { ...call, type: 'tool-call-completed', toolCall: { type: 'shell', args,
        result: { status: 'success', value: {
          exitCode: 0, signal: '', executionTime: 1,
          [channel === 'stdout' ? 'stderr' : 'stdout']: 'other',
          [channel]: `e ${value} z`,
        } },
      } } },
    ];
    const expected = channel === 'stdout' ? 'e [REDACTED] zother' : 'e [REDACTED]other z';
    let checked = 0;
    for (let split = 1; split < fakeKey.length; split++) {
      const plain = channel === 'stdout' ? `e ${ordinary} zother` : `e ${ordinary.slice(0, split)}other${ordinary.slice(split)} z`;
      const baseline = await replay(rows(ordinary, split), undefined, 'none', compatibility, ordered);
      assert.equal(textDeltas(baseline.observed, 'command_output'), plain);
      for (const route of routes) {
        const calls: string[] = [];
        const actual = await replay(rows(fakeKey, split), (text, { field }) => {
          if (field === 'command_output') calls.push(text);
          return text;
        }, route, compatibility, ordered);
        const control = await replay(rows(ordinary, split), undefined, route, compatibility, ordered);
        const label = JSON.stringify({ channel, split, route });
        assert.notDeepEqual(actual.ingress, control.ingress, label);
        assert.equal(textDeltas(control.observed, 'command_output'), plain, label);
        assert.equal(textDeltas(actual.observed, 'command_output'), expected, label);
        assert.equal(calls.join(''), expected, label);
        assert(!JSON.stringify([actual.outputs, calls]).includes(fakeKey), label);
        assert.deepEqual(actual.writes, control.writes, label);
        checked++;
      }
    }
    counts.push(checked);
  }
  assert.deepEqual(counts, [248, 248]);
});

for (const ordered of [false, true]) test(`child progress snapshots retain ordinary text ending in a key prefix in ${ordered ? 'ordered' : 'direct'} mode`, async () => {
  const task = { callId: 'child-progress', modelCallId: 'model' };
  const args = { description: 'Check the list', prompt: 'Check the list', agentId: 'native-progress' };
  const chunks = [`Checking the fixture ${fakeKey[0]}`, ` list and the hook ${fakeKey.slice(0, 4)}`];
  const rows = [
    { source: 'delta', payload: { ...task, type: 'tool-call-started', toolCall: { type: 'task', args } } },
    ...chunks.map((text) => ({ source: 'delta' as const, payload: { ...task, type: 'tool-call-delta', taskUpdate: { type: 'text-delta', text } } })),
    { source: 'delta', payload: { ...task, type: 'tool-call-completed', toolCall: { type: 'task', args,
      result: { status: 'success', value: { isBackground: false, backgroundReason: 'unspecified' } },
    } } },
  ] satisfies CursorFixture['rows'];
  const progress = (result: Awaited<ReturnType<typeof replay>>) => result.observed.flatMap((event) =>
    event.type === 'collaboration.updated' && event.payload.node.progress ? [event.payload.node.progress] : []);
  const control = await replay(rows, undefined, 'none', compatibility, ordered);
  for (const route of routes) {
    const guarded = await replay(rows, undefined, route, compatibility, ordered);
    const snapshots = progress(guarded);
    assert(snapshots.every((snapshot, index) => index === 0 || snapshot.startsWith(snapshots[index - 1]!)));
    assert.equal(snapshots.at(-1), progress(control).at(-1));
    assert.equal(snapshots.at(-1), chunks.join(''));
    assert.equal(textDeltas(guarded.observed, 'assistant_text'), chunks.join(''));
    assert.deepEqual(guarded.writes.send, control.writes.send);
  }
});

for (const ordered of [false, true]) test(`a terminal child assistant step and its native suffix share a credential hold in ${ordered ? 'ordered' : 'direct'} mode`, async () => {
  const task = { callId: 'child-suffix', modelCallId: 'model' };
  const args = { description: 'Check the result', prompt: 'Check the result', agentId: 'native-suffix' };
  const rows = (value: string, split: number): CursorFixture['rows'] => [
    { source: 'delta', payload: { ...task, type: 'tool-call-started', toolCall: { type: 'task', args } } },
    { source: 'delta', payload: { ...task, type: 'tool-call-completed', toolCall: { type: 'task', args,
      result: { status: 'success', value: {
        isBackground: false, backgroundReason: 'unspecified',
        conversationSteps: [{ assistantMessage: { text: `Native result ${value.slice(0, split)}` } }],
        resultSuffix: `${value.slice(split)} done`,
      } },
    } } },
  ];
  const baseline = await replay(rows(ordinary, 0), undefined, 'none', compatibility, ordered);
  const expected = textDeltas(baseline.observed, 'assistant_text').replace(ordinary, '[REDACTED]');
  let cases = 0;
  for (let split = 0; split <= fakeKey.length; split++) for (const route of routes) {
    const seen: string[] = [];
    const actual = await replay(rows(fakeKey, split), (value) => { seen.push(value); return value; }, route, compatibility, ordered);
    const control = await replay(rows(ordinary, split), undefined, route, compatibility, ordered);
    assert.equal(textDeltas(actual.observed, 'assistant_text'), expected);
    assert.equal(textDeltas(control.observed, 'assistant_text').replace(ordinary, '[REDACTED]'), expected);
    assert.equal(actual.observed.findLast((event) => event.type === 'collaboration.updated')?.payload.node.progress, expected);
    assert(!seen.join('').includes(fakeKey));
    assert.deepEqual(actual.writes, control.writes);
    cases++;
  }
  assert.equal(cases, (fakeKey.length + 1) * routes.length);
});
