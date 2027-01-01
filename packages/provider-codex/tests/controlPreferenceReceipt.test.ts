// ------------------------------------------------------------------------------------------------
//                controlPreferenceReceipt.test.ts - Independent Codex preference and readback replay
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { ControlError, controlReason, createControlReceipt } from '@agen-ai/provider-kit';

import { codexControlSchema, parseCodexControlReceipt } from '../src/controlReceipt.js';
import type { CodexControlObserver, CodexControlSelection } from '../src/controlTypes.js';

const shared = { provider: codexControlSchema.provider, schemaRevision: 2, fields: codexControlSchema.fields };
const proposal = { proposalRevision: 'choice', launchId: 'launch', runtime: { route: 'chatgpt', version: '0.180.0' } };
const pair = { model: 'chosen', reasoningEffort: 'high', collaboration: 'default' } as const;
const additional = {
  requestUserInput: true, updatePlan: false, viewImage: true, shellTool: false, verbosity: 'medium', summary: 'auto',
} as const;
const selection = {
  ...pair, ...additional, webSearch: 'disabled', imageGeneration: false,
} as const satisfies CodexControlSelection;

// Keep the wire contract independent of the native writer and its config mapping.
const config = [
  ['verbosity', 'model_verbosity'], ['webSearch', 'web_search'], ['shellTool', 'features.shell_tool'],
  ['viewImage', 'features.view_image'], ['imageGeneration', 'features.image_generation'],
  ['updatePlan', 'tools.update_plan.enabled'], ['requestUserInput', 'tools.experimental_request_user_input.enabled'],
] as const;
const features = ['shellTool', 'viewImage', 'imageGeneration'] as const;
const registry = 'experimentalFeature/list';
const settings = 'thread/settings/updated';
const turn = [
  { field: 'model', destination: 'turn/start.model', value: pair.model },
  { field: 'reasoningEffort', destination: 'turn/start.effort', value: pair.reasoningEffort },
  { field: 'summary', destination: 'turn/start.summary', value: selection.summary },
  { field: 'collaboration', destination: 'turn/start.collaborationMode', value: pair.collaboration },
] as const;

function opening(schema = codexControlSchema, choice: CodexControlSelection = selection, model: string = pair.model) {
  const observer = createControlReceipt(schema, { ...proposal, selection: choice });
  observer.sent('model', 'thread/start.model', pair.model);
  for (const [field, key] of config) {
    if (choice[field] !== undefined) observer.sent(field, 'thread/start.config.' + key, choice[field]);
  }
  observer.bind({ sessionId: 'thread' });
  observer.reported('model', 'thread/start', model);
  observer.reported('approvalPolicy', 'thread/start', 'on-request');
  observer.reported('approvalsReviewer', 'thread/start', 'user');
  observer.reported('access', 'thread/start', { kind: 'sandbox', mode: 'read-only' });
  return observer;
}

function verifyFeatures(observer: CodexControlObserver) {
  for (const field of features) observer.reported(field, registry, selection[field]);
  return observer;
}

test('the current inventory distinguishes writes, effective thread flags, sticky summary settings and actual use', () => {
  const observer = opening();
  const before = parseCodexControlReceipt(observer.receipt());
  assert.equal(before.schemaRevision, 3);
  for (const [field] of config) {
    const row = before.fields.find(entry => entry.field === field);
    assert.deepEqual([row?.selected, row?.outcome, row?.reason], [selection[field], 'unavailable', 'missing']);
  }
  verifyFeatures(observer).dispatch(turn);
  assert.equal(observer.receipt().fields.find(row => row.field === 'summary')?.outcome, 'unavailable');
  observer.bind({ requestId: 'request', turnId: 'turn' });
  observer.reported('summary', settings, selection.summary);
  for (const field of features) {
    assert.throws(() => observer.used(field, registry, selection[field]), TypeError);
    assert.throws(() => observer.reported(field, registry, selection[field]), TypeError);
    assert.throws(() => observer.conflict(field, registry), TypeError);
  }
  assert.throws(() => observer.used('summary', settings, selection.summary), TypeError);
  observer.settle('completed');
  observer.cleanup('confirmed');
  const receipt = parseCodexControlReceipt(JSON.parse(JSON.stringify(observer.receipt())));
  assert.deepEqual(receipt, observer.receipt());
  for (const [field, value] of Object.entries({ ...additional, imageGeneration: false, webSearch: 'disabled' })) {
    const row = receipt.fields.find(entry => entry.field === field);
    assert.equal(row?.selected, value);
    const observed = field === 'summary' || features.some(name => name === field);
    assert.equal(row?.outcome, observed ? 'matched' : 'unavailable');
    assert.equal(row?.earliest, field === 'summary' ? 'during_run' : observed ? 'before_input' : 'unavailable');
  }
  assert.equal(parseCodexControlReceipt({ ...receipt, schemaRevision: 2 }).schemaRevision, 2);
  assert.throws(() => parseCodexControlReceipt({ ...receipt, schemaRevision: 4 }), TypeError);
});

test('feature readback requires the verified thread, exact selected flags and a complete check before dispatch', () => {
  const unbound = createControlReceipt(codexControlSchema, { ...proposal, selection });
  assert.throws(() => unbound.reported('shellTool', registry, false), TypeError);
  const unselected = opening(codexControlSchema, pair);
  assert.throws(() => unselected.reported('shellTool', registry, false), TypeError);
  assert.throws(() => createControlReceipt(codexControlSchema, {
    ...proposal, selection: pair, requireBeforeInput: ['shellTool'],
  }), TypeError);
  const observer = opening();
  assert.throws(() => observer.reported('shellTool', 'thread/start', false), TypeError);
  assert.throws(() => observer.reported('viewImage', registry, true), TypeError);
  assert.throws(() => observer.conflict('shellTool', registry), TypeError);
  observer.reported('shellTool', registry, false);
  assert.throws(() => observer.reported('shellTool', registry, false), TypeError);
  const partial = observer.receipt();
  assert.throws(() => observer.dispatch(turn), TypeError);
  assert.deepEqual(observer.receipt(), partial);
  observer.refuse(controlReason('incomplete', 'open', 'viewImage'));
  assert.deepEqual(parseCodexControlReceipt(observer.receipt()), observer.receipt());
  const forged = opening(shared);
  forged.dispatch(turn);
  assert.throws(() => parseCodexControlReceipt(forged.receipt()), TypeError);
});

test('a refused opening cannot claim verified features after the model contradicted the proposal', () => {
  const observer = opening(shared, selection, 'different');
  verifyFeatures(observer);
  observer.refuse(controlReason('mismatch', 'open', 'model'));
  assert.throws(() => parseCodexControlReceipt(observer.receipt()), TypeError);
});

test('opening mismatch and pre-send drift preserve the contradiction and cannot publish a turn', () => {
  for (const phase of ['open', 'send'] as const) {
    const observer = opening();
    if (phase === 'open') observer.reported('shellTool', registry, true);
    else verifyFeatures(observer).conflict('shellTool', registry);
    assert.throws(() => observer.reported('viewImage', registry, true), TypeError);
    assert.throws(() => observer.dispatch(turn), error => error instanceof ControlError && error.reason.code === 'mismatch');
    observer.refuse(controlReason('mismatch', phase, 'shellTool'));
    const receipt = parseCodexControlReceipt(observer.receipt());
    assert.equal(receipt.fields.find(entry => entry.field === 'shellTool')?.outcome, 'mismatch');
    assert.ok(!receipt.observations.some(event => event.kind === 'sent' && event.destination.startsWith('turn/start.')));
  }
});

test('only a selected summary on the correlated primary settings update can match or conflict', () => {
  const observer = verifyFeatures(opening());
  observer.dispatch(turn);
  assert.throws(() => observer.reported('summary', settings, 'auto'), TypeError);
  assert.throws(() => observer.conflict('summary', settings), TypeError);
  observer.bind({ requestId: 'request', turnId: 'turn' });
  for (const source of ['thread/start', 'thread/started', 'thread/read', registry]) {
    assert.throws(() => observer.reported('summary', source, 'auto'), TypeError);
    assert.throws(() => observer.conflict('summary', source), TypeError);
  }
  observer.conflict('summary', settings);
  observer.reported('summary', settings, 'auto');
  assert.equal(parseCodexControlReceipt(observer.receipt()).fields.find(entry => entry.field === 'summary')?.outcome, 'mismatch');
  const omitted = opening(codexControlSchema, pair);
  omitted.dispatch(turn.filter(write => write.field !== 'summary'));
  omitted.bind({ requestId: 'request', turnId: 'turn' });
  assert.throws(() => omitted.reported('summary', settings, 'auto'), TypeError);
  assert.throws(() => omitted.conflict('summary', settings), TypeError);
});

test('cleanup timing cannot authorize a new summary report or conflict after settlement', () => {
  for (const cleanup of ['owed', 'confirmed'] as const) {
    for (const kind of ['reported', 'conflict']) {
      const observer = verifyFeatures(opening(shared));
      observer.dispatch(turn);
      observer.bind({ requestId: 'request', turnId: 'turn' });
      observer.cleanup(cleanup);
      observer.settle('completed');
      assert.deepEqual(parseCodexControlReceipt(observer.receipt()), observer.receipt());
      if (kind === 'reported') observer.reported('summary', settings, selection.summary);
      else observer.conflict('summary', settings);
      assert.equal(observer.receipt().observations.at(-1)?.timing, 'cleanup');
      assert.throws(() => parseCodexControlReceipt(observer.receipt()), TypeError);
    }
  }
});

test('only ordered, complete thread preferences can bind a session, including explicit false', () => {
  const observer = opening();
  observer.refuse(controlReason('denied', 'send'));
  const receipt = parseCodexControlReceipt(observer.receipt());
  for (const [field] of config) {
    const writes = [...receipt.observations];
    const index = writes.findIndex(fact => fact.kind === 'sent' && fact.field === field);
    const fact = writes[index];
    assert.ok(fact?.kind === 'sent');
    assert.throws(() => parseCodexControlReceipt({
      ...receipt, observations: writes.toSpliced(index, 1), revision: receipt.revision - 1,
    }), TypeError, field);
    [writes[index - 1], writes[index]] = [fact, writes[index - 1]!];
    assert.throws(() => parseCodexControlReceipt({ ...receipt, observations: writes }), TypeError, field);
  }
});

test('even an opening refusal cannot turn a changed or valueless preference into a native write', () => {
  for (const substitute of [true, undefined]) {
    const observer = createControlReceipt(shared, { ...proposal, selection: { ...pair, shellTool: false } });
    observer.sent('model', 'thread/start.model', pair.model);
    if (substitute === undefined) observer.sent('shellTool', 'thread/start.config.features.shell_tool');
    else observer.sent('shellTool', 'thread/start.config.features.shell_tool', substitute);
    observer.refuse(controlReason('denied', 'open'));
    assert.throws(() => parseCodexControlReceipt(observer.receipt()), TypeError);
  }
});

test('the summary must follow effort in the original dispatch and cannot survive a refused turn', () => {
  for (const batch of [
    [turn[0], turn[1], turn[3]], [turn[0], turn[1], turn[3], turn[2]], [turn[0], turn[2], turn[1], turn[3]],
  ]) {
    const observer = verifyFeatures(opening());
    const before = observer.receipt();
    assert.throws(() => observer.dispatch(batch), TypeError);
    assert.deepEqual(observer.receipt(), before);
    const forged = verifyFeatures(opening(shared));
    forged.dispatch(batch);
    assert.throws(() => parseCodexControlReceipt(forged.receipt()), TypeError);
  }
  const draft = verifyFeatures(opening(shared));
  for (const { field, destination, value } of turn) draft.sent(field, destination, value);
  assert.throws(() => parseCodexControlReceipt(draft.receipt()), TypeError);
  draft.refuse(controlReason('denied', 'send'));
  assert.throws(() => parseCodexControlReceipt(draft.receipt()), TypeError);
});

test('Plan cannot enable checklist updates and the API key route cannot enable image generation', () => {
  for (const [route, choice] of [
    ['chatgpt', { ...pair, collaboration: 'plan', updatePlan: true }],
    ['api_key', { ...pair, imageGeneration: true }],
  ] as const) {
    const runtime = { ...proposal.runtime, route };
    const impossible = createControlReceipt(shared, { ...proposal, runtime, selection: choice }).receipt();
    assert.throws(() => parseCodexControlReceipt(impossible), TypeError);
    const disabled = createControlReceipt(codexControlSchema, {
      ...proposal, runtime, selection: { ...choice, imageGeneration: false, updatePlan: false },
    });
    assert.deepEqual(parseCodexControlReceipt(disabled.receipt()), disabled.receipt());
  }
});

test('the untagged inventory still excludes each previously unavailable choice even with corresponding writes', () => {
  function untagged(choice: CodexControlSelection) {
    const observer = opening(shared, choice);
    observer.dispatch(turn.filter(write => write.field !== 'summary' || choice.summary !== undefined));
    const { schemaRevision: _revision, ...receipt } = observer.receipt();
    return {
      ...receipt, fields: receipt.fields.map(row => row.field === 'summary' || features.some(field => row.field === field)
        ? { ...row, earliest: 'unavailable' } : row),
    };
  }
  const prior = { ...pair, imageGeneration: true, webSearch: 'cached' } as const;
  const saved = untagged(prior);
  assert.deepEqual(parseCodexControlReceipt(saved), saved);
  assert.equal(parseCodexControlReceipt({ ...saved, runtime: { ...proposal.runtime, route: 'api_key' } }).send, 'dispatched');
  assert.throws(() => parseCodexControlReceipt({ ...saved, schemaRevision: 2 }), TypeError);
  for (const [field, value] of Object.entries(additional)) {
    const forged = untagged({ ...prior, [field]: value });
    assert.throws(() => parseCodexControlReceipt(forged), TypeError, field);
  }
});
