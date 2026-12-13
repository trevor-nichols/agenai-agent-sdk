// ------------------------------------------------------------------------------------------------
//                credentialPublicationTasks.test.ts - Task and child text: cut, revised and artifact output
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { type CursorFixture, type CursorSdkFixtureRow } from '../src/testing/index.js';
import { fakeKey } from './support.js';
import { routes } from './support/credentialRoutes.js';
import { ordinary, replay, semantic } from './support/credentialReplay.js';
import { reference } from './support/d56Oracle.js';
import { compatibility } from './support/recordings.js';
import { start, delta, end, content } from './support/publicationEdges.js';

for (const ordered of [false, true]) test(`D56 resolves a cut child prefix at the half-length threshold (${ordered ? 'ordered' : 'direct'})`, async () => {
  const task = { callId: 'foreground-cut', modelCallId: 'model' };
  const agentId = 'native-foreground-cut';
  const recording = { ...compatibility, result: { id: compatibility.result.id, status: 'cancelled' as const } };
  const rows = (raw: string): CursorFixture['rows'] => [
    { source: 'delta', payload: { ...task, type: 'tool-call-started', toolCall: {
      type: 'task', args: { description: 'Inspect', prompt: 'Inspect', agentId },
    } } },
    { source: 'delta', payload: { ...task, type: 'tool-call-delta', taskUpdate: { type: 'text-delta', text: raw } } },
  ];
  let cases = 0;
  for (const before of ['', 'Child ended with ']) for (let split = 1; split < fakeKey.length; split++) {
    const ordinaryText = before + fakeKey.slice(0, split);
    const baseline = await replay(rows(ordinaryText), undefined, 'none', recording, ordered);
    assert.equal(content(baseline, 'assistant_text'), ordinaryText);
    for (const route of routes) {
      const seen: string[] = [];
      const observed = await replay(rows(ordinaryText), (value, { field }) => {
        if (field === 'task.progress') seen.push(value);
        return value;
      }, route, recording, ordered);
      const twin = await replay(rows(before + ordinary.slice(0, split)), undefined, route, recording, ordered);
      const expected = split * 2 >= fakeKey.length ? before + '[REDACTED]' : ordinaryText;
      assert.equal(content(twin, 'assistant_text'), before + ordinary.slice(0, split));
      assert.equal(content(observed, 'assistant_text'), expected);
      assert.equal(seen.join(''), expected);
      const completed = observed.observed.find((event) => event.type === 'item.completed' && event.providerRefs?.conversationId === agentId);
      assert(completed?.type === 'item.completed');
      assert.equal(completed.payload.status, 'canceled');
      const child = observed.observed.findLast((event) => event.type === 'collaboration.updated');
      assert(child?.type === 'collaboration.updated');
      assert.equal(child.payload.node.progress, expected);
      assert.equal(child.payload.node.outcome, undefined);
      assert(observed.diagnostics.some(({ reasonCode }) => reasonCode === 'cursor_subagent_outcome_unknown'));
      assert.deepEqual(observed.writes.send, baseline.writes.send);
      cases++;
    }
  }
  assert.equal(cases, 2 * (fakeKey.length - 1) * routes.length);
});

for (const ordered of [false, true]) for (const kind of ['command_output', 'assistant_text'] as const) {
  test(`D56 settles separate ${kind} copies at their own raw positions (${ordered ? 'ordered' : 'direct'})`, async () => {
    const task = { callId: 'revised-child', modelCallId: 'model' };
    const args = { description: 'Inspect', prompt: 'Inspect', agentId: 'native-revised-child' };
    const rows = (value: string, split: number, status: 'credential-elsewhere' | 'replace' | 'extend'): CursorFixture['rows'] => {
      const raw = 'Draft: ' + value.slice(0, split);
      const final = status === 'extend' ? raw + ' safe text' : 'Final: ' + (status === 'credential-elsewhere' ? value + ' done' : 'safe text');
      if (kind === 'command_output') return [start, delta('stdout', raw), end(final, '')];
      return [
        { source: 'delta', payload: { ...task, type: 'tool-call-started', toolCall: { type: 'task', args } } },
        { source: 'delta', payload: { ...task, type: 'tool-call-delta', taskUpdate: { type: 'text-delta', text: raw } } },
        { source: 'delta', payload: { ...task, type: 'tool-call-completed', toolCall: {
          type: 'task', args, result: { status: 'success', value: { isBackground: false, backgroundReason: 'unspecified',
            conversationSteps: [{ assistantMessage: { text: final } }] } },
        } } },
      ];
    };
    let cases = 0;
    for (const status of ['credential-elsewhere', 'replace', 'extend'] as const) for (let split = 1; split < fakeKey.length; split++) {
      const raw = 'Draft: ' + fakeKey.slice(0, split);
      const rest = status === 'extend' ? ' safe text' : status === 'credential-elsewhere' ? 'Final: ' + fakeKey + ' done' : 'Final: safe text';
      const expected = reference([{ value: 0, text: raw }, { value: Number(status !== 'extend'), text: rest }], [fakeKey]);
      const baseline = await replay(rows(fakeKey, split, status), undefined, 'none', compatibility, ordered);
      assert.equal(content(baseline, kind), raw + rest);
      for (const route of routes) {
        const seen: string[] = [];
        const guarded = await replay(rows(fakeKey, split, status), (value, { field }) => {
          if (field === (kind === 'assistant_text' ? 'task.progress' : kind)) seen.push(value);
          return value;
        }, route, compatibility, ordered);
        const twin = await replay(rows(ordinary, split, status), undefined, route, compatibility, ordered);
        assert.equal(content(twin, kind), content(baseline, kind).replaceAll(fakeKey, ordinary).replace(fakeKey.slice(0, split), ordinary.slice(0, split)));
        assert.equal(content(guarded, kind), expected);
        assert.equal(seen.join(''), expected);
        assert.deepEqual(guarded.writes, twin.writes);
        cases++;
      }
    }
    assert.equal(cases, 3 * (fakeKey.length - 1) * routes.length);
  });
}

for (const ordered of [false, true]) test(`checkpoint, native write and child artifacts agree with their ordinary twin (${ordered ? 'ordered' : 'direct'})`, async () => {
  const task = { modelCallId: 'model', callId: 'artifact-child' };
  const child = { description: 'Make a plan', prompt: 'Make a plan', agentId: 'native-artifact-child' };
  const rows = (value: string, fraction: number): CursorSdkFixtureRow[] => {
    const plant = (text: string) => {
      const at = Math.floor(text.length * fraction);
      return text.slice(0, at) + value + text.slice(at);
    };
    const warning = plant('The local database opened in memory. ') + 'Its checkpoint may be unavailable after the process exits.';
    const write = plant('  Requested text\n');
    const persisted = plant('  Persisted text\n');
    return [
      { source: 'message', payload: { type: 'status', agent_id: compatibility.agentId, run_id: compatibility.result.id,
        status: 'RUNNING', message: warning } },
      { source: 'delta', payload: { type: 'tool-call-completed', modelCallId: 'model', callId: 'write', toolCall: {
        type: 'write', args: { path: 'report.txt', fileText: write, returnFileContentAfterWrite: true },
        result: { status: 'success', value: { path: 'report.txt', linesCreated: 1, fileSize: 100, fileContentAfterWrite: persisted } },
      } } },
      { source: 'delta', payload: { ...task, type: 'tool-call-started', toolCall: { type: 'task', args: child } } },
      ...['First', 'Second'].map((name, index) => ({ source: 'delta', payload: { ...task, type: 'tool-call-delta', taskUpdate: {
        type: 'tool-call-completed', modelCallId: 'child-model', callId: `plan-${index}`,
        toolCall: { type: 'createPlan', args: { plan: plant(`# ${name} plan\n`) },
          result: { status: 'success', value: {} } },
      } } } satisfies CursorSdkFixtureRow)),
      { source: 'delta', payload: { ...task, type: 'tool-call-completed', toolCall: { type: 'task', args: child,
        result: { status: 'success', value: { isBackground: false, backgroundReason: 'unspecified' } },
      } } },
    ];
  };
  let pairs = 0;
  for (const route of routes) for (const fraction of [0, 0.5, 1]) {
    const seen: string[] = [];
    const guarded = await replay(rows(fakeKey, fraction), (value) => { seen.push(value); return value; }, route, compatibility, ordered);
    const control = await replay(rows(ordinary, fraction), undefined, route, compatibility, ordered);
    const baseline = await replay(rows(ordinary, fraction), undefined, 'none', compatibility, ordered);
    assert.notDeepEqual(guarded.ingress, control.ingress);
    assert(!JSON.stringify([guarded.outputs, seen]).includes(fakeKey));
    assert.deepEqual(semantic(guarded), semantic(control));
    assert.deepEqual(semantic(control), semantic(baseline));
    assert.deepEqual(guarded.writes, control.writes);
    const notices = guarded.observed.flatMap((event) => event.type === 'runtime.warning' && event.payload.code === 'cursor_checkpoint_unavailable'
      ? [event.payload.message] : []);
    assert.equal(notices.length, 1);
    assert.match(notices[0]!, /\[REDACTED\]/u);
    const file = guarded.observed.flatMap((event) => event.type === 'content.delta' && event.payload.streamKind === 'file_change_output'
      ? [event.payload.delta] : []);
    assert.equal(file.join('').match(/\[REDACTED\]/gu)?.length, 2);
    const artifacts = guarded.outputs.flatMap((entry) => entry.kind === 'artifact' ? [entry] : []);
    assert.equal(artifacts.length, 2);
    for (const { candidate, providerRefs } of artifacts) {
      assert.equal(providerRefs?.conversationId, child.agentId);
      assert.equal(candidate.source.kind, 'bytes');
      assert.match(Buffer.from(candidate.source.bytes).toString(), /\[REDACTED\]/u);
    }
    const node = guarded.observed.findLast((event) => event.type === 'collaboration.updated')?.payload.node;
    assert.deepEqual(node?.artifactIds, artifacts.map(({ candidate }) => candidate.descriptor.artifactId).sort());
    assert.equal(guarded.observed.filter((event) => event.type === 'artifact.referenced' && event.providerRefs?.conversationId === child.agentId).length, 2);
    pairs++;
  }
  assert.equal(pairs, 24);
});
