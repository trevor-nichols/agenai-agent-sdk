// ------------------------------------------------------------------------------------------------
//                publicParity.test.ts - Check additive wire mutations at the public runtime output
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { corpusCasePaths, leafAt, object, replaceCorpusValue } from './support/nativeCorpus.js';
import { approvals, captures, next, publicLeaves, publicEventSequences, type Replay } from './support/parityAssertions.js';
import { FOLLOWUP, replayPublicGrokRecording } from './support/publicRecording.js';
import { ADDITIVE_FIELD, recordedResponses } from './support/replayWire.js';

test('the public native turn preserves text, final command output and file creation when nested tags change', async () => {
  const { fixture } = captures.find(({ file }) => file.endsWith('/native-turn.json'))!;
  const baseline = await replayPublicGrokRecording(fixture);
  const check = (result: Replay) => {
    const transcript = { assistant_text: '', reasoning_summary: '', command_output: '' };
    for (const entry of result.output) {
      if (entry.kind !== 'event' || entry.event.type !== 'content.delta') continue;
      const { streamKind, delta } = entry.event.payload;
      if (streamKind !== 'assistant_text' && streamKind !== 'reasoning_summary' && streamKind !== 'command_output') continue;
      transcript[streamKind] += delta;
    }
    return transcript;
  };
  const expected = check(baseline);
  assert.ok(expected.assistant_text && expected.reasoning_summary);
  assert.equal(expected.command_output, 'hello.txt\nnotes.txt\n');
  let checked = 0;
  for (const path of corpusCasePaths(fixture, 'classifications')) {
    if (path[0] !== 'turn' || path[2] !== 'notify' || !path.includes('content') || path.at(-1) !== 'type'
      || path.includes('_meta')) continue;
    // This narrow proof gives a fast before/after and mutation run. The full census covers the remaining paths.
    const parent = object(leafAt(fixture, path.slice(0, -1)));
    if (!('text' in parent) && !('content' in parent) && !('path' in parent)) continue;
    const changed = await replayPublicGrokRecording(replaceCorpusValue(fixture, path, next));
    assert.deepEqual(check(changed), expected, path.join('.'));
    assert.ok(changed.output.some((entry) => entry.kind === 'event' && entry.event.type === 'item.completed'
      && entry.event.payload.itemKind === 'file_change'
      && entry.event.payload.details?.changes.some(({ changeKind, path: file }) => changeKind === 'created' && file === 'hello.txt')),
    path.join('.'));
    assert.deepEqual(changed.reverse, baseline.reverse);
    assert.deepEqual(changed.effects, baseline.effects);
    checked += 1;
  }
  assert.ok(checked > 15);
});

test('an unfamiliar recorded setter type preserves the acknowledged effort without a rollback', async () => {
  const { fixture } = captures.find(({ file }) => file.endsWith('/initialize-and-session.json'))!;
  const path = [...corpusCasePaths(fixture.setReasoningEffort, 'classifications')].find((candidate) =>
    candidate.at(-1) === 'type' && object(leafAt(fixture.setReasoningEffort, candidate.slice(0, -1))).currentValue === 'low');
  assert.ok(path && fixture.setReasoningEffort);
  const baseline = await replayPublicGrokRecording(fixture);
  const changed = await replayPublicGrokRecording({ ...fixture,
    setReasoningEffort: replaceCorpusValue(fixture.setReasoningEffort, path, next),
  });
  assert.deepEqual(changed.failures, []);
  assert.equal(baseline.effects.length, 1);
  assert.deepEqual(changed.effects, baseline.effects);
  assert.ok(changed.publicReads.some((entry) => object(entry).status === 'completed'));
  assert.ok(publicLeaves(changed, undefined).has(FOLLOWUP));
});

test('an unfamiliar update kind is ignored and diagnosed even when Grok supplies redundant metadata', async () => {
  const { fixture } = captures.find(({ file }) => file.endsWith('/native-turn.json'))!;
  const path = [...corpusCasePaths(fixture, 'classifications')].find((candidate) =>
    candidate.at(-1) === 'sessionUpdate' && leafAt(fixture, candidate) === 'agent_message_chunk'
    && object(object(leafAt(fixture, candidate.slice(0, -2)))._meta).updateType === 'AgentMessageChunk');
  assert.ok(path);
  const baseline = await replayPublicGrokRecording(fixture);
  const changed = await replayPublicGrokRecording(replaceCorpusValue(fixture, path, next));
  assert.deepEqual(changed.failures, []);
  assert.ok(publicLeaves(changed, undefined).has(FOLLOWUP));
  assert.notDeepEqual(publicLeaves(changed, undefined), publicLeaves(baseline, undefined));
  assert.equal(changed.diagnostics.filter(({ reasonCode }) => reasonCode === 'grok_build_acp_unknown_session_update').length, 1);
  assert.ok(!JSON.stringify(changed.diagnostics).includes(next));
  assert.deepEqual(changed.reverse, baseline.reverse);
  assert.deepEqual(changed.effects, baseline.effects);
});

test('Grok observation and interaction data survive additional object fields', async () => {
  const { fixture } = captures.find(({ file }) => file.endsWith('/shell-permission-and-question.json'))!;
  const control = await replayPublicGrokRecording(fixture);
  const cases = [...corpusCasePaths(fixture, 'objects')].filter((path) => path.at(-2) === 'modelUsage');
  assert.ok(cases.length >= 2);
  for (const path of cases) {
    const changed = await replayPublicGrokRecording(replaceCorpusValue(fixture, path, next));
    assert.deepEqual(changed.failures, [], path.join('.'));
    assert.deepEqual(changed.reverse, control.reverse, path.join('.'));
    assert.deepEqual(changed.effects, control.effects, path.join('.'));
    assert.deepEqual(publicLeaves(changed, undefined), publicLeaves(control, undefined), path.join('.'));
  }
});


test('recorded notification and request envelope mutations reach the wire', async () => {
  const { fixture } = captures.find(({ file }) => file.endsWith('/native-turn.json'))!;
  for (const kind of ['notify', 'request']) {
    const index = fixture.turn!.findIndex((step) => Object.hasOwn(step, kind));
    assert.notEqual(index, -1, kind);
    const changed = await replayPublicGrokRecording(replaceCorpusValue(fixture, ['turn', index, kind, ADDITIVE_FIELD], next),
      { wireMarker: { value: next, path: [ADDITIVE_FIELD] } });
    assert.deepEqual(changed.failures, []);
  }
  const inert = replaceCorpusValue(fixture, ['turn', 0, ADDITIVE_FIELD], next);
  await assert.rejects(replayPublicGrokRecording(inert, { wireMarker: { value: next, path: [ADDITIVE_FIELD] } }),
    /mutation never reached the provider wire/u);
});

for (const member of ['result', 'error'] as const) {
  test(`the recorded ${member} mutation distinguishes the envelope from its payload`, async () => {
    const { fixture } = captures.find(({ file }) => file.endsWith(member === 'result' ? '/native-turn.json' : '/prompt-rejection.json'))!;
    const response = recordedResponses(fixture).find((entry) =>
      entry.member === member && (member === 'error' || entry.source[0] === 'turn'));
    assert.ok(response);
    const nested = replaceCorpusValue(fixture, [...response.source, ADDITIVE_FIELD], next);
    await assert.rejects(replayPublicGrokRecording(nested, { wireMarker: { value: next, path: [ADDITIVE_FIELD] } }),
      /mutation never reached the provider wire at fixture_additive_field/u);
    const changed = await replayPublicGrokRecording(fixture, { responseEnvelope: { response, value: next } });
    assert.deepEqual(changed.failures, []);
    await assert.rejects(replayPublicGrokRecording(fixture, { responseEnvelope: {
      response: { ...response, requestIndex: 1 }, value: next,
    } }), /mutation reached the wrong JSON-RPC reply/u);
  });
}

test('the compact response body marker belongs to the recorded prompt reply', async () => {
  const { fixture } = captures.find(({ file }) => file.endsWith('/compact.json'))!;
  const [response] = recordedResponses(fixture);
  assert.ok(response);
  const changed = replaceCorpusValue(fixture, [...response.source, ADDITIVE_FIELD], next);
  const marker = { value: next, path: [response.member, ADDITIVE_FIELD], response };
  const replay = await replayPublicGrokRecording(changed, { wireMarker: marker });
  assert.deepEqual(replay.failures, []);
  await assert.rejects(replayPublicGrokRecording(changed, { wireMarker: {
    ...marker, response: { ...response, requestIndex: 1 },
  } }), /mutation reached the wrong JSON-RPC reply/u);
});

test('additive wire envelopes and unknown methods preserve the recorded public turn and the same session', async () => {
  const { fixture } = captures.find(({ file }) => file.endsWith('/native-turn.json'))!;
  const control = await replayPublicGrokRecording(fixture);
  const changed = await replayPublicGrokRecording(fixture, { additiveWire: true });
  assert.deepEqual(changed.failures, []);
  assert.ok(changed.envelopes > 40);
  assert.equal(changed.launches, control.launches);
  assert.deepEqual(changed.reverse, control.reverse);
  assert.deepEqual(approvals(changed), control.nativeMenus);
  assert.deepEqual(publicLeaves(changed, undefined), publicLeaves(control, undefined));
  assert.deepEqual(publicEventSequences(changed), publicEventSequences(control));
  assert.deepEqual(changed.additiveErrors, [{ code: -32601, message: 'Method not found' }]);
});

test('an unfamiliar terminal tool status keeps its recorded output and cannot imply success', async () => {
  const { fixture } = captures.find(({ file }) => file.endsWith('/native-turn.json'))!;
  const path = [...corpusCasePaths(fixture, 'classifications')].find((candidate) => {
    const update = object(leafAt(fixture, candidate.slice(0, -1)));
    return candidate.at(-1) === 'status' && update.status === 'completed' && object(update.rawOutput).type === 'Bash';
  });
  assert.ok(path);
  const control = await replayPublicGrokRecording(fixture);
  const changed = await replayPublicGrokRecording(replaceCorpusValue(fixture, path, next));
  assert.deepEqual(changed.failures, []);
  assert.deepEqual(publicLeaves(changed, undefined), publicLeaves(control, undefined));
  assert.deepEqual(changed.reverse, control.reverse);
  assert.ok(changed.output.some((entry) => entry.kind === 'event' && entry.event.type === 'item.completed'
    && entry.event.payload.itemKind === 'command_execution' && entry.event.payload.status === 'canceled'));
});

test('interruption preserves the transcript and native cancel write when its stop reason becomes unfamiliar', async () => {
  const control = await replayPublicGrokRecording({}, { interruptStopReason: 'cancelled' });
  const changed = await replayPublicGrokRecording({}, { interruptStopReason: next });
  assert.deepEqual(control.failures, []);
  assert.deepEqual(changed.failures, []);
  for (const result of [control, changed]) {
    assert.ok(publicLeaves(result, undefined).has('Text before interruption.'));
    assert.ok(publicLeaves(result, undefined).has(FOLLOWUP));
  }
  assert.deepEqual(changed.effects, control.effects);
  assert.equal(changed.effects.filter(([method]) => method === 'session/cancel').length, 1);
  assert.deepEqual(control.publicReads.at(-1), { status: 'canceled' });
  assert.deepEqual(changed.publicReads.at(-1), { status: 'accepted' });
  assert.ok(changed.diagnostics.some(({ reasonCode }) => reasonCode === 'grok_build_acp_unknown_prompt_stop_reason'));
});

test('an unfamiliar recorded tool progress status retains the subject sequence and title', async () => {
  const { fixture } = captures.find(({ file }) => file.endsWith('/shell-permission-and-question.json'))!;
  const path = [...corpusCasePaths(fixture, 'classifications')].find((candidate) => {
    const update = object(leafAt(fixture, candidate.slice(0, -1)));
    return candidate.at(-1) === 'status' && update.sessionUpdate === 'tool_call_update'
      && update.status === 'in_progress' && Array.isArray(update.content) && update.content.length > 0;
  });
  assert.ok(path);
  const control = await replayPublicGrokRecording(fixture);
  const changed = await replayPublicGrokRecording(replaceCorpusValue(fixture, path, next));
  assert.deepEqual(changed.failures, []);
  assert.deepEqual(publicEventSequences(changed), publicEventSequences(control));
  assert.deepEqual(publicLeaves(changed, undefined), publicLeaves(control, undefined));
  assert.deepEqual(changed.reverse, control.reverse);
});
