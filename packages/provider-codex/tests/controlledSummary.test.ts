// ------------------------------------------------------------------------------------------------
//                controlledSummary.test.ts - Codex summary writes and turn-scoped settings evidence
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test from 'node:test';

import { ControlError, controlReason } from '@agen-ai/provider-kit';

import { assertControlFrame, controlOpeningSettings, controlTurnSettings, immutableControlFrame } from '../src/node/controls/wire.js';
import { controlledObservation, observationThread } from './support/selectionTurn.js';

const { active, opening, threadId } = observationThread;
const pair = { model: 'chosen', effort: 'low' };
const draft = { ...pair, approvalPolicy: 'on-request', approvalsReviewer: 'user' };
const preset = { model: 'chosen', reasoning_effort: 'low', developer_instructions: null };
const base = { threadId, input: [{ type: 'text', text: 'Continue.' }], cwd: '/fixture' };
const mismatch = (error: unknown) => error instanceof ControlError && error.reason.code === 'mismatch';

test('only an explicit summary reaches turn/start beside the exact pair and default preset', () => {
  for (const summary of [undefined, 'auto', 'concise', 'detailed', 'none'] as const) {
    const run = controlledObservation(undefined, summary);
    const { controls } = run;
    const thread = { model: 'chosen', cwd: '/fixture', serviceTier: 'fast' };
    assert.deepEqual(controlOpeningSettings(controls), thread);
    const openingFrame = {
      ...thread, serviceName: 'fixture', approvalPolicy: 'on-request', approvalsReviewer: 'user', sandbox: 'read-only',
    };
    assertControlFrame(controls, 'thread/start', openingFrame);
    assert.throws(() => assertControlFrame(controls, 'thread/start', { ...openingFrame, summary: 'none' }), mismatch);
    run.dispatch();
    const params = { ...base, ...controlTurnSettings(controls.selection, draft) };
    const frame = immutableControlFrame({ id: 'request', method: 'turn/start', params });
    assertControlFrame(controls, frame.method, frame.params);
    const explicit = summary === undefined ? {} : { summary };
    assert.deepEqual(frame.params, {
      ...base, ...draft, ...explicit, collaborationMode: { mode: 'default', settings: preset },
    });
    const writes = run.observer.receipt().observations.flatMap(fact =>
      fact.kind === 'sent' && fact.destination.startsWith('turn/start.') ? [[fact.destination, fact.value]] : []);
    assert.deepEqual(writes, [
      ['turn/start.model', 'chosen'], ['turn/start.approvalPolicy', 'on-request'], ['turn/start.approvalsReviewer', 'user'],
      ['turn/start.effort', 'low'], ...(summary === undefined ? [] : [['turn/start.summary', summary]]),
      ['turn/start.collaborationMode', 'default'],
    ]);
    if (summary === undefined) assert.throws(() => assertControlFrame(controls, frame.method, { ...params, summary: 'none' }), mismatch);
  }
});

test('the Plan preset cannot replace summary, change the approved pair or carry a nested override', () => {
  const run = controlledObservation(undefined, 'none');
  run.dispatch();
  const selection = { ...run.controls.selection, collaboration: 'plan' } as const;
  const controls = { ...run.controls, selection };
  const collaborationMode = { mode: 'plan', settings: preset };
  const plan = { ...draft, collaborationMode };
  const params = { ...base, ...controlTurnSettings(selection, plan) };
  assert.deepEqual(params, { ...base, ...plan, summary: 'none' });
  assertControlFrame(controls, 'turn/start', params);
  for (const summary of [null, 'auto', 'none']) {
    assert.throws(() => controlTurnSettings(selection, { ...plan, summary }), mismatch);
  }
  for (const altered of [
    { ...base, ...plan }, { ...params, summary: null }, { ...params, summary: 'auto' },
    ...[{ summary: 'none' }, { model: 'other' }, { reasoning_effort: 'high' }].map(override => ({
      ...params, collaborationMode: { mode: 'plan', settings: { ...preset, ...override } },
    })),
  ]) assert.throws(() => assertControlFrame(controls, 'turn/start', altered), mismatch);
});

test('a summary update confirms only the selected summary and cannot establish model or effort', () => {
  const run = controlledObservation(undefined, 'none');
  run.update({ summary: 'detailed' });
  run.dispatch({ ...opening, summary: 'concise' });
  run.update({ summary: 'none' });
  run.reply();
  run.boundary('turn/completed');
  const { legacy, reports, receipt } = run.finish();
  assert.equal(legacy.kind, 'unavailable');
  assert.equal(receipt.invalidation, undefined);
  assert.equal(receipt.fields.find(row => row.field === 'summary')?.outcome, 'matched');
  assert.equal(receipt.fields.find(row => row.field === 'reasoningEffort')?.outcome, 'unavailable');
  assert.deepEqual(reports, [{
    kind: 'reported', field: 'summary', source: 'thread/settings/updated', timing: 'during_run', value: 'none',
  }]);
});

test('sticky defaults, snapshots, child threads, late and unselected settings cannot resolve summary', () => {
  for (const summary of [undefined, 'auto'] as const) {
    const run = controlledObservation(undefined, summary);
    run.update({ summary: 'auto' });
    run.dispatch();
    run.reply();
    run.watch.beginRead('read', new AbortController().signal);
    run.watch.received({ id: 'read', result: { thread: { ...active, summary: 'auto' } } });
    run.watch.received({ method: 'thread/started', params: { thread: { ...active, summary: 'none' } } });
    run.update({ summary: 'none' }, 'child');
    if (summary === undefined) run.update({ summary: 'none' });
    run.boundary('turn/completed');
    run.update({ summary: 'none' });
    const { receipt } = run.finish();
    assert.equal(run.invalidated(), false);
    assert.equal(receipt.invalidation, undefined);
    assert.equal(receipt.observations.some(row => 'field' in row && row.field === 'summary' && row.kind !== 'sent'), false);
  }
});

test('contradictory and malformed summary reports stay invalidated after correction without exposing raw data', () => {
  for (const summary of ['concise', null, 'private-value', { detail: 'private-value' }]) {
    const run = controlledObservation(undefined, 'auto');
    run.dispatch();
    run.reply();
    run.update({ ...pair, modelProvider: 'openai', summary });
    run.update({ summary: 'auto' });
    assert.equal(run.invalidated(), true);
    run.boundary('turn/completed');
    const { receipt, legacy } = run.finish('invalidated');
    assert.equal(legacy.kind, 'reported');
    assert.equal(receipt.invalidation?.code, 'mismatch');
    assert.equal(receipt.invalidation?.field, 'summary');
    assert.equal(receipt.fields.find(row => row.field === 'summary')?.outcome, 'mismatch');
    assert.equal(receipt.observations.some(row => row.kind === 'conflict' && row.field === 'summary'), summary !== 'concise');
    assert.doesNotMatch(JSON.stringify(receipt), /private-value/);
  }
});

for (const cleanup of ['owed', 'confirmed'] as const) {
  test(`the original reader publishes buffered summary contradictions with cleanup ${cleanup}`, () => {
    for (const summary of ['concise', null]) {
      const run = controlledObservation(undefined, 'auto');
      run.dispatch();
      run.reply();
      run.update({ summary });
      run.update({ ...pair, modelProvider: 'openai', summary: 'auto' });
      run.boundary('turn/completed');
      run.observer.cleanup(cleanup);
      const { receipt } = run.finish('invalidated');
      assert.equal(receipt.terminal, 'completed');
      assert.deepEqual(receipt.invalidation, controlReason('mismatch', 'observe', 'summary'));
      assert.equal(receipt.fields.find(row => row.field === 'summary')?.outcome, 'mismatch');
      assert.equal(receipt.fields.find(row => row.field === 'reasoningEffort')?.outcome, 'matched');
      const summaries = receipt.observations.flatMap(row =>
        (row.kind === 'reported' || row.kind === 'conflict') && row.field === 'summary' ? [[row.kind, row.timing]] : []);
      assert.deepEqual(summaries, [[summary === null ? 'conflict' : 'reported', 'cleanup'], ['reported', 'cleanup']]);
    }
  });
}
