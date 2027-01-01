// ------------------------------------------------------------------------------------------------
//                controlReceipt.test.ts - Portable native controls, preparation and independent replay
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { parseAgentSessionId } from '@agen-ai/agent-protocol';
import { ControlError, controlReason, createControlReceipt } from '@agen-ai/provider-kit';

import { parseCodexControlReceipt, type CodexControlMenu, type CodexControlSelection } from '../src/index.js';
import { codexControlSchema } from '../src/controlReceipt.js';
import { codexControlFields } from '../src/controlTypes.js';
import { codexSessionSelections } from '../src/node/configurationCatalog.js';
import { prepareCodexControls } from '../src/node/controls/prepare.js';
import { codexPreferenceConfig, observeCodexPreferences } from '../src/node/controls/preferences.js';
import { assertHistoricalCodexReplay } from './support/historicalControlReceipt.js';

test('the original Codex receipt replays offline and rejects mixed or malformed records', assertHistoricalCodexReplay);

const menu: CodexControlMenu = {
  version: 1, fields: codexControlFields,
  models: [{
    id: 'picker', model: 'dispatch', label: 'Example', isDefault: true,
    supportedReasoningEfforts: ['medium', 'future-99'], defaultReasoningEffort: 'medium', serviceTiers: ['default', 'fast'],
    preferences: { summary: [], verbosity: [], shellTool: [], viewImage: [], imageGeneration: [false] },
  }],
  approvalPolicies: ['on-request', 'never'], approvalsReviewers: ['user', 'auto_review'],
  sandboxModes: ['read-only'], permissionProfiles: [':read-only'],
  collaborationModes: [{ mode: 'plan', reasoningEffort: 'medium' }, { mode: 'default' }],
  webSearchModes: ['disabled'], features: { imageGeneration: [false] },
  inherit: ['approvalPolicy', 'approvalsReviewer', 'access', 'serviceTier', 'collaboration', 'summary',
    'verbosity', 'webSearch', 'shellTool', 'viewImage', 'imageGeneration', 'updatePlan', 'requestUserInput'],
  exclusions: [],
};
const minimal = { model: 'dispatch', reasoningEffort: 'future-99' };
const explicit = {
  ...minimal, approvalPolicy: 'on-request', approvalsReviewer: 'user', access: { kind: 'profile', id: ':read-only' },
  collaboration: 'default', serviceTier: { kind: 'listed', id: 'fast' }, webSearch: 'disabled', imageGeneration: false,
} as const satisfies CodexControlSelection;
const input = { menu, sessionId: parseAgentSessionId('one'), requireBeforeInput: [] };
const proposal = { proposalRevision: 'choice', launchId: 'launch', runtime: { route: 'chatgpt', version: '0.180.0' } };

test('projection uses dispatch model, exact effort and approved native selectors only', () => {
  const direct = prepareCodexControls({ ...input, selection: minimal });
  assert.deepEqual(Object.fromEntries(codexSessionSelections(direct.sessionConfiguration)), {
    model: 'dispatch', reasoning_effort: 'future-99',
  });
  assert.equal(codexPreferenceConfig(minimal), undefined);
  const full = prepareCodexControls({ ...input, selection: explicit });
  assert.deepEqual(Object.fromEntries(codexSessionSelections(full.sessionConfiguration)), {
    model: 'dispatch', reasoning_effort: 'future-99', approval_policy: 'on-request',
    approvals_reviewer: 'user', permission_profile: ':read-only',
  });
  assert.deepEqual(codexPreferenceConfig(explicit), { web_search: 'disabled', 'features.image_generation': false });
  assert.equal(prepareCodexControls({
    ...input, selection: { ...minimal, collaboration: 'plan', reasoningEffort: 'medium', serviceTier: { kind: 'standard' } },
  }).interactionMode, 'plan');
});

test('selection is closed across omissions, dependencies, policy boundaries and native preferences', () => {
  for (const change of [
    { model: 'picker' }, { reasoningEffort: 'absent' }, { model: 'codex-default' }, { revision: 2 },
    { approvalPolicy: 'never', approvalsReviewer: 'user' }, { approvalsReviewer: 'auto_review' },
    { access: { kind: 'sandbox', mode: 'workspace-write' } }, { access: { kind: 'profile', id: ':full-access' } },
    { access: { kind: 'sandbox', mode: 'read-only', id: ':read-only' } },
    { serviceTier: { kind: 'standard', id: 'default' } }, { serviceTier: null }, { serviceTier: { kind: 'listed', id: 'default' } },
    { serviceTier: { kind: 'listed', id: 'other' } }, { collaboration: 'plan' }, { openingReasoningEffort: 'low' },
    { shellTool: true }, { shellTool: 0 }, { shellTool: null }, { verbosity: 'low' }, { summary: 'none' },
    { webSearch: 'live' }, { webSearch: true }, { viewImage: false }, { requestUserInput: false }, { updatePlan: false },
    { config: { web_search: 'disabled' } }, { 'tools.web_search': true }, { features: {}, 'features.image_generation': false },
    { 'features.multi_agent_v2': true, 'agents.enabled': false }, { 'model_auto_compact_token_limit': 0 },
  ]) {
    assert.throws(() => prepareCodexControls({ ...input, selection: { ...minimal, ...change } as CodexControlSelection }), ControlError);
  }
  assert.throws(() => prepareCodexControls({ ...input, menu: {
    ...menu, inherit: menu.inherit.filter(field => field !== 'access'),
  }, selection: minimal }), ControlError);
  for (const field of ['openingReasoningEffort', 'reasoningEffort', 'collaboration', 'shellTool'] as const) {
    assert.throws(() => prepareCodexControls({ ...input, selection: minimal, requireBeforeInput: [field] }), ControlError);
  }
});

// The shared observer computes consistent timing, field outcomes and revisions for negative replay cases.
const shared = { provider: codexControlSchema.provider, schemaRevision: 2, fields: codexControlSchema.fields };

function opening(schema = codexControlSchema) {
  const observer = createControlReceipt(schema, { ...proposal, selection: explicit });
  observer.sent('model', 'thread/start.model', explicit.model);
  observer.sent('approvalPolicy', 'thread/start.approvalPolicy', explicit.approvalPolicy);
  observer.sent('approvalsReviewer', 'thread/start.approvalsReviewer', explicit.approvalsReviewer);
  observer.sent('access', 'thread/start.permissions', explicit.access);
  observer.sent('serviceTier', 'thread/start.serviceTier', explicit.serviceTier);
  observeCodexPreferences(explicit, observer);
  observer.bind({ sessionId: 'thread' });
  observer.reported('model', 'thread/start', explicit.model);
  observer.reported('openingReasoningEffort', 'thread/start', 'medium');
  observer.reported('approvalPolicy', 'thread/start', explicit.approvalPolicy);
  observer.reported('approvalsReviewer', 'thread/start', explicit.approvalsReviewer);
  observer.reported('access', 'thread/start', explicit.access);
  observer.reported('serviceTier', 'thread/start', { kind: 'listed', id: 'priority' });
  observer.reported('imageGeneration', 'experimentalFeature/list', false);
  return observer;
}

const turnWrites = [
  { field: 'model', destination: 'turn/start.model', value: explicit.model },
  { field: 'approvalPolicy', destination: 'turn/start.approvalPolicy', value: explicit.approvalPolicy },
  { field: 'approvalsReviewer', destination: 'turn/start.approvalsReviewer', value: explicit.approvalsReviewer },
  { field: 'access', destination: 'turn/start.permissions', value: explicit.access },
  { field: 'reasoningEffort', destination: 'turn/start.effort', value: explicit.reasoningEffort },
  { field: 'collaboration', destination: 'turn/start.collaborationMode', value: explicit.collaboration },
] as const;

function launch(schema = codexControlSchema) {
  const observer = opening(schema);
  observer.dispatch(turnWrites);
  return observer;
}

test('a turn write without dispatch cannot replay even after refusal and cleanup', () => {
  for (const { field, destination, value } of turnWrites) {
    const observer = opening(shared);
    observer.sent(field, destination, value);
    const draft = observer.receipt();
    observer.refuse(controlReason('denied', 'send'));
    assert.throws(() => parseCodexControlReceipt(observer.receipt()), TypeError, destination);
    observer.cleanup('confirmed');
    assert.throws(() => parseCodexControlReceipt(observer.receipt()), TypeError, destination);
    assert.throws(() => parseCodexControlReceipt(draft), TypeError, destination);
  }
});

test('a stored refusal cannot acquire opening confirmation by reordering observations', () => {
  const observer = opening();
  observer.refuse(controlReason('denied', 'send'));
  observer.cleanup('owed');
  observer.cleanup('confirmed');
  const receipt = parseCodexControlReceipt(observer.receipt());
  const policy = receipt.observations.find(fact => fact.kind === 'reported' && fact.field === 'approvalPolicy');
  assert.ok(policy);
  const observations = receipt.observations.filter(fact => fact !== policy);
  observations.splice(observations.findIndex(fact => fact.kind === 'refuse') + 1, 0, policy);
  assert.throws(() => parseCodexControlReceipt({ ...receipt, observations }), TypeError);
});

test('an opening refusal permits only cleanup, including a later successful retry', () => {
  const observer = createControlReceipt(codexControlSchema, { ...proposal, selection: minimal });
  observer.sent('model', 'thread/start.model', minimal.model);
  observer.bind({ sessionId: 'thread' });
  observer.reported('model', 'thread/start', minimal.model);
  observer.refuse(controlReason('denied', 'open'));
  assert.throws(() => observer.reported('approvalPolicy', 'thread/start', explicit.approvalPolicy), TypeError);
  assert.throws(() => observer.conflict('access', 'thread/start'), TypeError);
  observer.cleanup('owed');
  assert.throws(() => observer.invalidate(controlReason('stale', 'observe')), TypeError);
  observer.cleanup('confirmed');
  const receipt = parseCodexControlReceipt(observer.receipt());
  assert.equal(receipt.cleanup, 'confirmed');
  assert.equal(receipt.fields.find(field => field.field === 'approvalPolicy')?.outcome, 'unavailable');
});

test('opening-only refusals and active dispatched turns remain replayable', () => {
  const observer = opening();
  assert.deepEqual(parseCodexControlReceipt(observer.receipt()), observer.receipt());
  observer.refuse(controlReason('denied', 'send'));
  observer.cleanup('confirmed');
  assert.deepEqual(parseCodexControlReceipt(observer.receipt()), observer.receipt());
  const active = launch();
  assert.deepEqual(parseCodexControlReceipt(active.receipt()), active.receipt());
  active.uncertain();
  assert.deepEqual(parseCodexControlReceipt(active.receipt()), active.receipt());
});

test('portable replay distinguishes opening defaults, canonical tier, sent preferences and late conflicts', () => {
  const observer = launch();
  const before = observer.receipt();
  const field = (name: string) => before.fields.find(entry => entry.field === name);
  assert.equal(field('reasoningEffort')?.outcome, 'unavailable');
  assert.equal(field('serviceTier')?.outcome, 'matched');
  assert.equal(field('imageGeneration')?.selected, false);
  assert.equal(field('imageGeneration')?.outcome, 'matched');
  assert.equal(field('webSearch')?.outcome, 'unavailable');
  assert.ok(before.observations.some(fact => fact.kind === 'reported' && fact.field === 'openingReasoningEffort'));
  observer.bind({ requestId: '1', turnId: 'turn' });
  observer.reported('reasoningEffort', 'thread/read', explicit.reasoningEffort);
  observer.reported('reasoningEffort', 'thread/settings/updated', 'medium');
  observer.reported('reasoningEffort', 'thread/read', explicit.reasoningEffort);
  observer.settle('completed');
  observer.cleanup('owed');
  const saved = JSON.parse(JSON.stringify(observer.receipt()));
  const replayed = parseCodexControlReceipt(saved);
  assert.deepEqual(replayed, observer.receipt());
  assert.equal(replayed.fields.find(entry => entry.field === 'reasoningEffort')?.outcome, 'mismatch');
  assert.equal(replayed.cleanup, 'owed');
  assert.equal(replayed.terminal, 'completed');
  assert.ok(Object.isFrozen(replayed.fields.find(entry => entry.field === 'access')?.selected));
});

for (const source of ['thread/read', 'thread/settings/updated']) {
  for (const cleanup of ['pending', 'owed', 'confirmed'] as const) {
    test(`${source} cannot revise a completed turn with cleanup ${cleanup}`, () => {
      const observer = launch(shared);
      observer.bind({ requestId: '1', turnId: 'turn' });
      observer.settle('completed');
      if (cleanup !== 'pending') observer.cleanup(cleanup);
      const completed = parseCodexControlReceipt(observer.receipt());
      assert.equal(completed.fields.find(entry => entry.field === 'reasoningEffort')?.outcome, 'unavailable');
      observer.reported('reasoningEffort', source, explicit.reasoningEffort);
      const changed = observer.receipt();
      assert.equal(changed.fields.find(entry => entry.field === 'reasoningEffort')?.outcome, 'matched');
      assert.throws(() => parseCodexControlReceipt(changed), TypeError);
    });
  }
}

test('settled failures cannot acquire native IDs or private settings conflicts', () => {
  const observer = launch(shared);
  observer.settle('failed');
  observer.bind({ requestId: '1', turnId: 'turn' });
  assert.throws(() => parseCodexControlReceipt(observer.receipt()), TypeError);
  for (const source of ['thread/read', 'thread/settings/updated', 'thread/started']) {
    const canceled = launch(shared);
    canceled.bind({ requestId: '1', turnId: 'turn' });
    canceled.settle('canceled');
    canceled.conflict('access', source);
    assert.throws(() => parseCodexControlReceipt(canceled.receipt()), TypeError);
  }
});

test('the original reader can settle a buffered terminal after disposal without changing evidence', () => {
  const observer = launch();
  observer.bind({ requestId: '1', turnId: 'turn' });
  observer.reported('reasoningEffort', 'thread/settings/updated', explicit.reasoningEffort);
  const fields = observer.receipt().fields;
  observer.cleanup('owed');
  observer.cleanup('confirmed');
  observer.settle('completed');
  observer.invalidate(controlReason('incomplete', 'observe'));
  const replayed = parseCodexControlReceipt(observer.receipt());
  assert.deepEqual(replayed.fields, fields);
  assert.equal(replayed.terminal, 'completed');
  assert.equal(replayed.cleanup, 'confirmed');
  assert.equal(replayed.observations.find(fact => fact.kind === 'settle')?.timing, 'cleanup');
});

test('thread/started cannot confirm any selection even when fully correlated', () => {
  for (const field of ['model', 'reasoningEffort', 'access'] as const) {
    const observer = launch(shared);
    observer.bind({ requestId: '1', turnId: 'turn' });
    observer.reported(field, 'thread/started', explicit[field]);
    assert.throws(() => parseCodexControlReceipt(observer.receipt()), TypeError);
  }
});

test('a thread read cannot substitute for a settings update confirming access', () => {
  const observer = launch();
  observer.bind({ requestId: '1', turnId: 'turn' });
  assert.throws(() => observer.reported('access', 'thread/read', explicit.access), TypeError);
  observer.reported('access', 'thread/settings/updated', explicit.access);
  const receipt = observer.receipt();
  assert.deepEqual(parseCodexControlReceipt(receipt), receipt);
  const observations = receipt.observations.map((fact) =>
    fact.kind === 'reported' && fact.field === 'access' && fact.source === 'thread/settings/updated'
      ? { ...fact, source: 'thread/read' } : fact);
  assert.throws(() => parseCodexControlReceipt({ ...receipt, observations }), TypeError);
});

test('the parser rejects impossible native history even when the common envelope could be consistent', () => {
  const observer = launch();
  const receipt = observer.receipt();
  assert.throws(() => observer.reported('model', 'thread/settings/updated', 'dispatch'));
  assert.throws(() => observer.bind({ requestId: '1', turnId: 'thread' }));
  assert.throws(() => observer.bind({ runId: 'other' }));
  const facts = receipt.observations;
  for (const altered of [
    { provider: 'other' }, { version: 2 }, { runtime: { ...proposal.runtime, route: 'proxy' } },
    { ids: { sessionId: 'other' } }, { ids: { sessionId: '/home/example' } },
    { observations: facts.map(fact => fact.kind === 'reported' && fact.field === 'model' ? { ...fact, source: 'thread/read' } : fact) },
    { observations: facts.map(fact => fact.kind === 'sent' && fact.field === 'access'
      ? { ...fact, destination: 'thread/start.sandbox' } : fact) },
    { observations: facts.filter(fact => fact.kind !== 'sent' || fact.field !== 'reasoningEffort'), revision: receipt.revision - 1 },
    { fields: receipt.fields.map(field => field.field === 'serviceTier' ? { ...field, selected: { ...explicit.serviceTier, raw: true } } : field) },
  ]) assert.throws(() => parseCodexControlReceipt({ ...receipt, ...altered }), TypeError);
  const rejection = createControlReceipt(codexControlSchema, { refusal: controlReason('denied', 'prepare', 'access') });
  assert.deepEqual(parseCodexControlReceipt(rejection.receipt()).ids, {});
});

test('a completed receipt cannot lose its entire primary binding and turn evidence', () => {
  const observer = launch();
  const dispatched = observer.receipt();
  observer.bind({ requestId: '1', turnId: 'turn' });
  observer.reported('reasoningEffort', 'thread/read', explicit.reasoningEffort);
  observer.settle('completed');
  observer.cleanup('confirmed');
  const completed = observer.receipt();
  const observations = completed.observations.filter(fact => fact.timing !== 'during_run' || fact.kind === 'settle');
  const stripped = {
    ...completed, observations, revision: observations.length + 1, ids: dispatched.ids, fields: dispatched.fields,
  };
  assert.deepEqual(parseCodexControlReceipt(completed), completed);
  assert.throws(() => parseCodexControlReceipt(stripped), TypeError);
});

test('protected or ambiguous primary evidence permits explicit invalidation, and failures need no invented IDs', () => {
  for (const code of ['incomplete', 'ambiguous'] as const) {
    const observer = launch();
    observer.invalidate(controlReason(code, 'observe'));
    observer.settle('completed');
    assert.deepEqual(parseCodexControlReceipt(observer.receipt()).invalidation, controlReason(code, 'observe'));
  }
  for (const terminal of ['failed', 'canceled', 'expired'] as const) {
    const observer = launch();
    observer.settle(terminal);
    const parsed = parseCodexControlReceipt(observer.receipt());
    assert.equal(parsed.terminal, terminal);
    assert.deepEqual(parsed.ids, { sessionId: 'thread' });
  }
});

test('private conflicts obey the same native source and correlation rules as visible reports', () => {
  const observer = launch();
  assert.throws(() => observer.conflict('access', 'thread/settings/updated'), TypeError);
  observer.bind({ requestId: '1', turnId: 'turn' });
  observer.conflict('access', 'thread/settings/updated');
  observer.settle('completed');
  const receipt = observer.receipt();
  const replayed = parseCodexControlReceipt(receipt);
  assert.equal(replayed.fields.find(field => field.field === 'access')?.outcome, 'mismatch');
  const observations = receipt.observations.map(fact =>
    fact.kind === 'conflict' ? { ...fact, source: 'thread/start' } : fact);
  assert.throws(() => parseCodexControlReceipt({ ...receipt, observations }), TypeError);
});

test('only the two built-in profiles can appear in version 1 even if every fact agrees', () => {
  const observer = launch();
  observer.bind({ requestId: '1', turnId: 'turn' });
  observer.settle('completed');
  const saved = JSON.stringify(observer.receipt());
  const substitute = (id: string) => JSON.parse(saved.replaceAll(':read-only', id));
  assert.equal(parseCodexControlReceipt(substitute(':workspace')).terminal, 'completed');
  assert.throws(() => parseCodexControlReceipt(substitute('arbitrary-profile')), TypeError);
  assert.throws(() => prepareCodexControls({
    ...input, menu: { ...menu, permissionProfiles: ['arbitrary-profile'] },
    selection: { ...minimal, access: { kind: 'profile', id: 'arbitrary-profile' } },
  }), ControlError);
});
