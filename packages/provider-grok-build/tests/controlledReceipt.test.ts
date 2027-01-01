// ------------------------------------------------------------------------------------------------
//                controlledReceipt.test.ts - Grok Build's one approved ACP projection and portable evidence
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { AGENT_PROTOCOL_COLLECTION_MAX_LENGTH, parseAgentSessionId } from '@agen-ai/agent-protocol';
import { ControlError, controlReason, createControlReceipt } from '@agen-ai/provider-kit';

import { grokBuildControlSchema } from '../src/controlReceipt.js';
import { grokBuildControlFields } from '../src/controlTypes.js';
import {
  parseGrokBuildControlReceipt, type GrokBuildControlField, type GrokBuildControlMenu,
  type GrokBuildControlSelection, type GrokBuildPromptUsage,
} from '../src/index.js';
import { grokBuildSessionSelections } from '../src/node/configurationCatalog.js';
import { prepareGrokBuildControls } from '../src/node/controls/prepare.js';
import { readGrokBuildPromptUsage } from '../src/promptUsage.js';
import { registerGrokBuildThresholdReceipts } from './support/controlledThresholdReceipt.js';
import { assertHistoricalGrokBuildReplay } from './support/historicalControlReceipts.js';

registerGrokBuildThresholdReceipts();

const reservationId = '67a7ec82-072d-4451-bb30-af5e03b82e1a';
const sessionId = parseAgentSessionId('sdk-session');
const model = 'grok-fixture';
const samplingModel = 'grok-fixture-thinking';
const effort = { id: 'effort-high', value: 'high', label: 'Detailed', samplingModel };
const row = {
  id: model, label: 'Fixture', efforts: [effort], inherited: { effort: effort.id, samplingModel }, resolvedModelId: model,
};
const menu: GrokBuildControlMenu = {
  version: 1, fields: grokBuildControlFields, models: [
    row, { id: 'grok-plain', label: 'Plain', efforts: [], inherited: { samplingModel: 'grok-plain' } },
    { id: 'grok-limited', label: 'Limited', efforts: [{ ...effort, id: 'light', value: 'low' }] },
  ], permissionModes: ['default', 'auto'], exclusions: [{ field: 'model', model: 'grok-hidden', reason: 'incomplete' }],
};
const selection = { reservationId, model, effort: effort.id, permissionMode: 'default' } as const;
const assigned = { sessionIdentity: 'provider-assigned', model, effort: effort.id } as const satisfies GrokBuildControlSelection;
const assignedMenu = { ...menu, sessionIdentity: assigned.sessionIdentity };
const nativeId = '703de2ed-097c-441a-93a6-dc7365ac6750';
const roster = '_x.ai/sessions/list';
function prepare(choice: unknown, required: GrokBuildControlField[] = [], catalog = menu) {
  return prepareGrokBuildControls({
    selection: choice as GrokBuildControlSelection, sessionId, menu: catalog, requireBeforeInput: required,
  });
}

test('host selectors carry native option IDs while the receipt retains the independently verified sampling model and wire value', () => {
  const prepared = prepare(selection, ['reservationId', 'model', 'effort', 'samplingModel', 'resolvedModelId']);
  assert.deepEqual([...grokBuildSessionSelections(prepared.sessionConfiguration)], [['model', model], ['reasoning_effort', effort.id]]);
  assert.equal(prepared.interactionMode, 'default');
  assert.deepEqual(prepared.fields, { ...selection, effortValue: effort.value, samplingModel });
  for (const id of [model, 'grok-plain']) {
    const omitted = prepare({ reservationId, model: id });
    assert.deepEqual([...grokBuildSessionSelections(omitted.sessionConfiguration)], [['model', id]]);
    assert.deepEqual(omitted.fields, { reservationId, model: id, samplingModel: id === model ? samplingModel : id });
  }
  assert.equal(prepare({ ...selection, permissionMode: 'auto' }).fields.permissionMode, 'auto');
  assert.equal(prepare({ ...selection, permissionMode: 'bypassPermissions' }, [], { ...menu,
    permissionModes: ['bypassPermissions'] }).fields.permissionMode, 'bypassPermissions');
});

test('discovery fixes one identity mode for the selection and required evidence', () => {
  assert.deepEqual(prepare(selection, ['reservationId'], { ...menu, sessionIdentity: 'reserved' }).fields, prepare(selection).fields);
  assert.deepEqual(prepare(assigned, ['sessionIdentity'], assignedMenu).fields, { ...assigned, effortValue: effort.value, samplingModel });
  assert.deepEqual(prepare({ sessionIdentity: assigned.sessionIdentity, model }, [], assignedMenu).fields,
    { sessionIdentity: assigned.sessionIdentity, model, samplingModel });
  for (const catalog of [menu, assignedMenu]) {
    for (const value of [{ model }, { ...assigned, reservationId }, { ...assigned, reservationId: undefined },
      { ...selection, sessionIdentity: undefined }, ...[null, false, 'reserved', nativeId].map(sessionIdentity => ({ model, sessionIdentity }))]) {
      assert.throws(() => prepare(value, [], catalog), ControlError);
    }
  }
  assert.throws(() => prepare(assigned), ControlError);
  assert.throws(() => prepare(selection, [], assignedMenu), ControlError);
  assert.throws(() => prepare(assigned, ['reservationId'], assignedMenu), ControlError);
  assert.throws(() => prepare(selection, ['sessionIdentity']), ControlError);
});

test('the update setting must match discovery exactly on either session identity path', () => {
  const rejected = (code: string) => (error: unknown) => error instanceof ControlError
    && error.reason.code === code && error.reason.phase === 'prepare' && error.reason.field === 'noAutoUpdate';
  for (const [catalog, choice] of [[menu, selection], [assignedMenu, assigned]] as const) {
    const isolated = { ...catalog, noAutoUpdate: true } as const;
    const approved = { ...choice, noAutoUpdate: true } as const;
    const normal = prepare(choice, [], catalog);
    const trial = prepare(approved, [], isolated);
    assert.deepEqual(trial.fields, { ...normal.fields, noAutoUpdate: true });
    assert.deepEqual(grokBuildSessionSelections(trial.sessionConfiguration), grokBuildSessionSelections(normal.sessionConfiguration));
    assert.throws(() => prepare(choice, [], isolated), rejected('stale'));
    assert.throws(() => prepare(approved, [], catalog), rejected('stale'));
    assert.throws(() => prepare(approved, ['noAutoUpdate'], isolated), rejected('unsupported'));
    for (const noAutoUpdate of [false, undefined, null, 1, 'true']) {
      assert.throws(() => prepare({ ...choice, noAutoUpdate }, [], isolated), rejected('invalid'));
      assert.throws(() => prepare(choice, [], { ...catalog, noAutoUpdate } as GrokBuildControlMenu), rejected('stale'));
    }
  }
});

test('reject mixed model menus, unsupported settings, ambiguous projections and impossible before-input requirements', () => {
  for (const value of [
    {}, { model }, { reservationId }, { ...selection, reservationId: 'not-a-uuid' },
    ...[{ model: 'default' }, { model: 'auto' }, { model: 'grok-default' }, { model: 'grok-hidden' },
      { model: 'grok-limited' }, { model: 'grok-plain' }, { effort: 'high' }, { effort: 'Detailed' },
      { effort: null }, { model: '/private/model' }, { permissionMode: 'plan' }, { permissionMode: 'bypassPermissions' },
      { permissionMode: 'acceptEdits' }, { settings: {} }, { flags: [] }, { autoMode: true }, { yoloMode: false },
      { promptUsage: {} }, { effortValue: 'high' }].map(item => ({ ...selection, ...item })),
    { reservationId, model: 'grok-limited' },
  ]) assert.throws(() => prepare(value), ControlError);
  assert.throws(() => prepareGrokBuildControls({ menu, selection, sessionId: parseAgentSessionId(reservationId),
    requireBeforeInput: [] }), ControlError);
  for (const models of [[row, row], [{ ...row, efforts: [effort, effort] }],
    [{ ...row, efforts: [effort, { ...effort, id: 'other' }] }]]) {
    assert.throws(() => prepare(selection, [], { ...menu, models }), ControlError);
  }
  for (const field of ['permissionMode', 'promptResult', 'promptUsage', 'effortValue'] as const) {
    assert.throws(() => prepare(selection, [field]), ControlError);
  }
  assert.throws(() => prepare({ reservationId, model: 'grok-plain' }, ['effort']), ControlError);
  assert.throws(() => prepare({ reservationId, model: 'grok-plain' }, ['resolvedModelId']), ControlError);
});

const proposal = { proposalRevision: 'revision', launchId: 'launch', runtime: { version: 'fixture', route: 'api-key' },
  selection: prepare(selection).fields };
const assignedProposal = { ...proposal, selection: prepare(assigned, [], assignedMenu).fields };
const { provider, fields, schemaRevision } = grokBuildControlSchema;
const generic = { provider, fields, schemaRevision };
const requestId = 'agenai-grok-5';
const turnId = 'agenai-turn-task';
const usage = { revision: 'grok-prompt-usage-1', accounting: 'delta', scope: 'turn', descendants: 'unknown', auxiliary: 'unknown',
  kind: 'measured', incomplete: false, counts: { inputTokens: 14, outputTokens: 7, reasoningTokens: 4, cacheRead: 6 },
  models: [{ modelId: 'grok-secondary', inputTokens: 10 }] } as const satisfies GrokBuildPromptUsage;

function sent(schema = grokBuildControlSchema, mode: 'reserved' | 'assigned' = 'reserved') {
  const observer = createControlReceipt(schema, mode === 'assigned' ? { ...assignedProposal, requireBeforeInput: ['sessionIdentity'] } : proposal);
  if (mode === 'reserved') {
    observer.sent('permissionMode', 'launch.permissionMode', selection.permissionMode);
    observer.sent('reservationId', 'session/new._meta.sessionId', reservationId);
  }
  observer.sent('model', 'session/new._meta.modelId', model);
  observer.sent('effortValue', 'session/new._meta.reasoningEffort', effort.value);
  return observer;
}

function opened(schema = grokBuildControlSchema, mode: 'reserved' | 'assigned' = 'reserved') {
  const observer = sent(schema, mode);
  observer.bind({ sessionId: mode === 'assigned' ? nativeId : reservationId });
  if (mode === 'assigned') observer.reported('sessionIdentity', roster, assigned.sessionIdentity);
  else observer.reported('reservationId', '_x.ai/session/info', reservationId);
  observer.reported('model', 'configOptions', model);
  observer.reported('effort', 'configOptions', effort.id);
  observer.reported('samplingModel', '_x.ai/session/info', samplingModel);
  observer.reported('resolvedModelId', '_x.ai/session/info', model);
  return observer;
}

function dispatched(schema = grokBuildControlSchema, mode: 'reserved' | 'assigned' = 'reserved') {
  const observer = opened(schema, mode);
  observer.reported('samplingModel', '_x.ai/session/info', samplingModel);
  observer.dispatch();
  observer.bind({ requestId });
  observer.bind({ turnId });
  return observer;
}

test('assigned replay retains the native UUID, explicit consent and roster proof without a sent reservation', () => {
  assertHistoricalGrokBuildReplay('assigned');
  const observer = dispatched(grokBuildControlSchema, 'assigned');
  observer.reported('promptResult', 'session/prompt', 'end_turn');
  observer.reported('promptUsage', 'session/prompt._meta.usage', usage);
  observer.settle('completed');
  observer.cleanup('confirmed');
  const receipt = parseGrokBuildControlReceipt(JSON.parse(JSON.stringify(observer.receipt())));
  assert.deepEqual(receipt.ids, { sessionId: nativeId, requestId, turnId });
  assert.deepEqual(receipt.observations.flatMap(fact => fact.kind === 'sent' ? [fact.field] : []), ['model', 'effortValue']);
  assert.equal(receipt.fields.find(row => row.field === 'sessionIdentity')?.outcome, 'matched');
  assert.equal(receipt.fields.find(row => row.field === 'reservationId')?.selected, undefined);
  assert.throws(() => parseGrokBuildControlReceipt({ ...receipt, ids: { ...receipt.ids, sessionId: reservationId } }), TypeError);
});

test('an assignment failure after the opening write cannot bind or confirm cleanup', () => {
  const preflight = createControlReceipt(grokBuildControlSchema, assignedProposal);
  preflight.refuse(controlReason('reused', 'open', 'sessionIdentity'));
  preflight.cleanup('confirmed');
  assert.deepEqual(parseGrokBuildControlReceipt(preflight.receipt()).ids, {});
  for (const source of ['session/new', '_x.ai/session/info', roster]) {
    const observer = sent(grokBuildControlSchema, 'assigned');
    observer.conflict('sessionIdentity', source);
    assert.throws(() => observer.bind({ sessionId: nativeId }), TypeError);
    observer.refuse(controlReason('mismatch', 'open', 'sessionIdentity'));
    observer.cleanup('owed');
    const receipt = parseGrokBuildControlReceipt(observer.receipt());
    assert.deepEqual(receipt.ids, {});
    assert.equal(receipt.cleanup, 'owed');
    assert.throws(() => observer.cleanup('confirmed'), TypeError);
  }
});

test('an in-flight opening can still establish cleanup ownership after disposal without admitting input', () => {
  for (const [observer, id, field, source, proof] of [
    [sent(), reservationId, 'reservationId', '_x.ai/session/info', reservationId],
    [sent(grokBuildControlSchema, 'assigned'), nativeId, 'sessionIdentity', roster, assigned.sessionIdentity],
  ] as const) {
    observer.cleanup('owed');
    observer.bind({ sessionId: id });
    assert.throws(() => parseGrokBuildControlReceipt(observer.receipt()), TypeError);
    observer.reported(field, source, proof);
    assert.throws(observer.dispatch, TypeError);
    observer.refuse(controlReason('canceled', 'open'));
    observer.cleanup('confirmed');
    const receipt = parseGrokBuildControlReceipt(observer.receipt());
    assert.equal(receipt.ids.sessionId, id);
    assert.equal(receipt.cleanup, 'confirmed');
    if (field === 'reservationId') assertHistoricalGrokBuildReplay('canceled');
  }
});

test('only an assigned pre-input roster can contradict the opening model or effort', () => {
  for (const field of ['model', 'effort'] as const) {
    const observer = opened(grokBuildControlSchema, 'assigned');
    observer.conflict(field, roster);
    assert.equal(parseGrokBuildControlReceipt(observer.receipt()).fields.find(row => row.field === field)?.outcome, 'mismatch');
    assert.throws(observer.dispatch, ControlError);
    const forged = opened(generic, 'assigned');
    forged.reported(field, roster, field === 'model' ? model : effort.id);
    assert.throws(() => parseGrokBuildControlReceipt(forged.receipt()), TypeError);
    const closing = opened(generic, 'assigned');
    closing.cleanup('owed');
    for (const invalid of [opened(generic), closing, dispatched(generic, 'assigned')]) {
      invalid.conflict(field, roster);
      assert.throws(() => parseGrokBuildControlReceipt(invalid.receipt()), TypeError);
    }
  }
});

test('offline replay rejects substituted ownership, setup alone or binding after an identity failure', () => {
  for (const source of ['session/new', '_x.ai/session/info']) {
    const observer = sent(generic, 'assigned');
    observer.bind({ sessionId: nativeId });
    observer.reported('sessionIdentity', source, assigned.sessionIdentity);
    assert.throws(() => parseGrokBuildControlReceipt(observer.receipt()), TypeError);
  }
  for (const scenario of ['malformed', 'missing-write', 'missing-effort', 'reserved-write', 'before-bind', 'invalidated',
    'reservation', 'duplicate', 'uncertain']) {
    const observer = createControlReceipt(generic, assignedProposal);
    if (scenario === 'reserved-write') observer.sent('reservationId', 'session/new._meta.sessionId', reservationId);
    if (scenario !== 'missing-write') observer.sent('model', 'session/new._meta.modelId', model);
    if (scenario !== 'missing-write' && scenario !== 'missing-effort') observer.sent('effortValue', 'session/new._meta.reasoningEffort', effort.value);
    if (scenario === 'invalidated') observer.invalidate(controlReason('mismatch', 'observe', 'sessionIdentity'));
    if (scenario === 'before-bind') observer.reported('sessionIdentity', roster, assigned.sessionIdentity);
    if (scenario === 'uncertain') {
      observer.refuse(controlReason('uncertain', 'open'));
      observer.cleanup('confirmed');
    } else {
      observer.bind({ sessionId: scenario === 'malformed' ? 'sdk-session' : nativeId });
      if (scenario === 'reservation') observer.reported('reservationId', '_x.ai/session/info', nativeId);
      else observer.reported('sessionIdentity', roster, assigned.sessionIdentity);
      if (scenario === 'duplicate') observer.reported('sessionIdentity', roster, assigned.sessionIdentity);
    }
    assert.throws(() => parseGrokBuildControlReceipt(observer.receipt()), TypeError, scenario);
  }
});

test('a receipt cannot request both identities or claim a transmitted assignment', () => {
  const observer = createControlReceipt(grokBuildControlSchema, assignedProposal);
  assert.throws(() => observer.sent('sessionIdentity', 'session/new._meta.sessionId', assigned.sessionIdentity), TypeError);
  for (const change of [{ selection: { ...proposal.selection, sessionIdentity: assigned.sessionIdentity } },
    { selection: { model, samplingModel } }, { requireBeforeInput: ['sessionIdentity'] as const }]) {
    assert.throws(() => createControlReceipt(grokBuildControlSchema, { ...proposal, ...change }), TypeError);
  }
  assert.throws(() => createControlReceipt(grokBuildControlSchema, { ...assignedProposal, requireBeforeInput: ['reservationId'] }), TypeError);
});

test('a settings refusal preserves independently proven cleanup ownership in assigned mode', () => {
  const observer = sent(grokBuildControlSchema, 'assigned');
  observer.invalidate(controlReason('mismatch', 'observe', 'model'));
  observer.bind({ sessionId: nativeId });
  observer.reported('sessionIdentity', roster, assigned.sessionIdentity);
  observer.refuse(controlReason('stale', 'open'));
  observer.cleanup('confirmed');
  const receipt = parseGrokBuildControlReceipt(observer.receipt());
  assert.equal(receipt.send, 'refused');
  assert.equal(receipt.cleanup, 'confirmed');
  assert.equal(receipt.ids.sessionId, nativeId);
});

test('historical reserved receipts replay with exactly the original field inventory', () => {
  assertHistoricalGrokBuildReplay('reserved-only');
  assertHistoricalGrokBuildReplay('reserved');
  assertHistoricalGrokBuildReplay('revision-2');
  assertHistoricalGrokBuildReplay('revision-3');
  const current = dispatched().receipt();
  for (const field of ['model', 'reservationId', 'promptUsage']) {
    assert.throws(() => parseGrokBuildControlReceipt({ ...current, fields: current.fields.filter(row => row.field !== field) }), TypeError);
  }
  const next = sent(grokBuildControlSchema, 'assigned').receipt();
  assert.throws(() => parseGrokBuildControlReceipt({ ...next, fields: next.fields.filter(row => row.field !== 'sessionIdentity') }), TypeError);
});

test('one prompt delta survives portable replay with late contradictory settings and outstanding cleanup', () => {
  const observer = dispatched();
  observer.reported('promptResult', 'session/prompt', 'end_turn');
  observer.reported('promptUsage', 'session/prompt._meta.usage', usage);
  observer.settle('completed');
  observer.reported('model', 'model_changed', 'default');
  observer.invalidate(controlReason('mismatch', 'observe', 'model'));
  observer.cleanup('owed');
  const receipt = parseGrokBuildControlReceipt(JSON.parse(JSON.stringify(observer.receipt())));
  assert.deepEqual(receipt, observer.receipt());
  assert.ok(Object.isFrozen(receipt.observations));
  assert.deepEqual(receipt.ids, { requestId, turnId, sessionId: reservationId });
  assert.equal(receipt.fields.find(field => field.field === 'permissionMode')?.outcome, 'unavailable');
  assert.equal(receipt.fields.find(field => field.field === 'model')?.outcome, 'mismatch');
  assert.equal(receipt.fields.find(field => field.field === 'effort')?.outcome, 'matched');
  assert.equal(receipt.terminal, 'completed');
  assert.equal(receipt.cleanup, 'owed');
  observer.cleanup('confirmed');
  assert.equal(parseGrokBuildControlReceipt(observer.receipt()).cleanup, 'confirmed');
  for (const patch of [{ ids: { requestId, turnId } }, { version: 2 }, { cleanup: 'confirmed' }, { prompt: 'not retained' }]) {
    assert.throws(() => parseGrokBuildControlReceipt({ ...receipt, ...patch }), TypeError);
  }
});

test('a prompt model report cannot replace either idle read or follow a result', () => {
  const source = 'session/prompt._meta.modelId';
  for (const scenario of ['early', 'duplicate', 'late', 'missing-invalidation', 'wrong-invalidation']) {
    const observer = scenario === 'early' ? opened(generic) : dispatched(generic);
    if (scenario === 'duplicate') observer.reported('samplingModel', source, samplingModel);
    if (scenario === 'late') observer.reported('promptResult', 'session/prompt', 'end_turn');
    if (scenario === 'missing-invalidation') observer.reported('samplingModel', source, model);
    else if (scenario === 'wrong-invalidation') {
      observer.conflict('samplingModel', source);
      observer.invalidate(controlReason('mismatch', 'observe', 'promptUsage'));
    } else observer.reported('samplingModel', source, samplingModel);
    assert.throws(() => parseGrokBuildControlReceipt(observer.receipt()), TypeError, scenario);
  }
});

test('a contradictory prompt model preserves a prior invalidation and the terminal outcome', () => {
  const observer = dispatched();
  const reason = controlReason('mismatch', 'observe', 'effort');
  observer.invalidate(reason);
  observer.reported('samplingModel', 'session/prompt._meta.modelId', model);
  observer.reported('promptResult', 'session/prompt', 'end_turn');
  observer.reported('promptUsage', 'session/prompt._meta.usage', usage);
  observer.settle('completed');
  const receipt = parseGrokBuildControlReceipt(observer.receipt());
  assert.deepEqual(receipt.invalidation, reason);
  assert.equal(receipt.fields.find(field => field.field === 'samplingModel')?.outcome, 'mismatch');
  assert.equal(receipt.terminal, 'completed');
});

test('sparse headers can only disprove selections, while catalog and idle reads precede dispatch', () => {
  for (const source of [
    '_x.ai/session/info', '_x.ai/models/list', 'session/update', '_x.ai/session/update',
    '_x.ai/session_notification', '_x.ai/models/update', '_x.ai/queue/changed',
  ]) {
    for (const field of ['model', 'effort'] as const) {
      const observer = opened();
      observer.conflict(field, source);
      const replay = parseGrokBuildControlReceipt(observer.receipt());
      assert.equal(replay.fields.find(row => row.field === field)?.outcome, 'mismatch');
      assert.throws(observer.dispatch, ControlError);
      const forged = opened(generic);
      forged.reported(field, source, field === 'model' ? model : effort.id);
      assert.throws(() => parseGrokBuildControlReceipt(forged.receipt()), TypeError);
      const lateReport = dispatched(generic);
      lateReport.reported(field, source, field === 'model' ? model : effort.id);
      assert.throws(() => parseGrokBuildControlReceipt(lateReport.receipt()), TypeError);
      const late = dispatched(generic);
      late.conflict(field, source);
      if (source === '_x.ai/session/info' || source === '_x.ai/models/list') assert.throws(() => parseGrokBuildControlReceipt(late.receipt()), TypeError);
      else assert.equal(parseGrokBuildControlReceipt(late.receipt()).fields.find(row => row.field === field)?.outcome, 'mismatch');
    }
  }
  const afterVerification = opened(generic);
  afterVerification.reported('samplingModel', '_x.ai/session/info', samplingModel);
  afterVerification.conflict('model', '_x.ai/models/list');
  assert.throws(() => parseGrokBuildControlReceipt(afterVerification.receipt()), TypeError);
});

test('a rewritten session is never bound and cannot acquire a confirmed cleanup receipt', () => {
  const observer = sent();
  observer.conflict('reservationId', 'session/new');
  observer.refuse(controlReason('mismatch', 'open', 'reservationId'));
  observer.cleanup('owed');
  const refused = parseGrokBuildControlReceipt(observer.receipt());
  assert.deepEqual(refused.ids, {});
  assert.equal(refused.cleanup, 'owed');
  assert.equal(refused.send, 'refused');
  const foreign = sent(generic);
  foreign.bind({ sessionId: 'another' });
  assert.throws(() => parseGrokBuildControlReceipt(foreign.receipt()), TypeError);
  const dishonest = sent(generic);
  dishonest.refuse(controlReason('uncertain', 'open'));
  dishonest.cleanup('confirmed');
  assert.throws(() => parseGrokBuildControlReceipt(dishonest.receipt()), TypeError);
});

test('replay requires ownership, independent idle reads, separate prompt IDs and a single correlated result', () => {
  for (const scenario of ['missing-read', 'duplicate', 'superseded', 'partial', 'no-id', 'combined', 'probe-rpc', 'out-of-order', 'duplicate-usage',
    'canceled', 'no-result', 'no-usage', 'late', 'child', 'refused']) {
    const observer = opened(generic);
    if (scenario === 'duplicate') observer.reported('effort', 'configOptions', effort.id);
    if (scenario !== 'missing-read') observer.reported('samplingModel', '_x.ai/session/info', samplingModel);
    if (scenario === 'superseded') observer.reported('model', 'config_option_update', model);
    if (scenario === 'refused') observer.refuse(controlReason('denied', 'send'));
    else {
      observer.dispatch();
      if (scenario === 'combined') observer.bind({ requestId, turnId });
      else if (scenario !== 'no-id') {
        observer.bind({ requestId: scenario === 'probe-rpc' ? 'agenai-grok-read-5' : requestId });
        if (scenario === 'partial') {
          assert.throws(() => parseGrokBuildControlReceipt(observer.receipt()), TypeError);
          continue;
        }
        observer.bind({ turnId });
      }
    }
    if (scenario === 'child') observer.child('unrelated');
    if (scenario === 'out-of-order') observer.reported('promptUsage', 'session/prompt._meta.usage', usage);
    if (scenario === 'late') observer.cleanup('confirmed');
    if (scenario === 'refused') observer.reported('model', 'model_changed', model);
    else {
      if (scenario !== 'no-result') observer.reported('promptResult', 'session/prompt', scenario === 'canceled' ? 'cancelled' : 'end_turn');
      if (scenario !== 'no-usage' && scenario !== 'no-result') observer.reported('promptUsage', 'session/prompt._meta.usage', usage);
      if (scenario === 'duplicate-usage') observer.reported('promptUsage', 'session/prompt._meta.usage', usage);
      observer.settle('completed');
    }
    assert.throws(() => parseGrokBuildControlReceipt(observer.receipt()), TypeError, scenario);
  }
});

test('invalidated and overflowing prompt evidence stay incomplete without dropping the terminal result', () => {
  for (const overflow of [false, true]) {
    const observer = dispatched();
    if (overflow) {
      for (let index = 0; index < AGENT_PROTOCOL_COLLECTION_MAX_LENGTH; index++) observer.reported('model', 'model_changed', model);
    } else observer.invalidate(controlReason('mismatch', 'observe'));
    observer.settle('completed');
    observer.cleanup('confirmed');
    const receipt = parseGrokBuildControlReceipt(observer.receipt());
    assert.equal(receipt.terminal, 'completed');
    assert.equal(receipt.overflow, overflow);
    assert.equal(!!receipt.invalidation, !overflow);
  }
});

test('the opening effort or its absence binds inherited sessions through the final idle check', () => {
  for (const scenario of ['changed', 'introduced', 'removed', 'restored', 'unchanged', 'sparse', 'absent', 'refused', 'late']) {
    const drift = ['changed', 'introduced', 'removed', 'restored'].includes(scenario);
    const observer = createControlReceipt(drift ? generic : grokBuildControlSchema, {
      ...proposal, selection: { reservationId, model, samplingModel },
    });
    observer.sent('reservationId', 'session/new._meta.sessionId', reservationId);
    observer.sent('model', 'session/new._meta.modelId', model);
    observer.bind({ sessionId: reservationId });
    observer.reported('reservationId', '_x.ai/session/info', reservationId);
    observer.reported('model', 'configOptions', model);
    if (scenario !== 'introduced' && scenario !== 'absent') observer.reported('effort', 'configOptions', 'low');
    observer.reported('samplingModel', '_x.ai/session/info', samplingModel);
    const update = (source: 'config_option_update' | 'model_changed', level?: string) => {
      observer.reported('model', source, model);
      if (level) observer.reported('effort', source, level);
    };
    if (scenario === 'removed' || scenario === 'absent') update('config_option_update');
    else if (scenario === 'sparse') update('model_changed');
    else if (scenario === 'unchanged') update('config_option_update', 'low');
    else if (scenario !== 'late') update('model_changed', 'high');
    if (scenario === 'restored') update('config_option_update', 'low');
    if (scenario === 'refused') {
      observer.conflict('effort', 'model_changed');
      observer.invalidate(controlReason('mismatch', 'observe', 'effort'));
      observer.refuse(controlReason('mismatch', 'send', 'effort'));
    } else {
      observer.reported('samplingModel', '_x.ai/session/info', samplingModel);
      observer.dispatch();
      observer.bind({ requestId });
      observer.bind({ turnId });
      observer.reported('promptResult', 'session/prompt', 'end_turn');
      observer.reported('promptUsage', 'session/prompt._meta.usage', usage);
      observer.settle('completed');
      if (scenario === 'late') {
        update('config_option_update', 'high');
        observer.conflict('effort', 'config_option_update');
        observer.invalidate(controlReason('mismatch', 'observe', 'effort'));
      }
    }
    observer.cleanup('confirmed');
    const read = () => parseGrokBuildControlReceipt(observer.receipt());
    if (drift) assert.throws(read, TypeError, scenario);
    else assert.deepEqual(read(), observer.receipt(), scenario);
  }
});

test('usage cannot carry unrelated counters, credentials, raw model material or a cumulative scope', () => {
  const observer = dispatched();
  observer.reported('promptResult', 'session/prompt', 'end_turn');
  for (const change of [{ accounting: 'cumulative' }, { revision: 'future' }, { counts: { inputTokens: -1 } },
    { counts: { inputTokens: 1, cacheRead: 2 } }, { counts: { numTurns: 2 } }, { raw: 'hidden' },
    { models: [{ modelId: '/private/id', inputTokens: 1 }] }, { models: [{ modelId: model }, { modelId: model }] }]) {
    assert.throws(() => observer.reported('promptUsage', 'session/prompt._meta.usage', { ...usage, ...change }), TypeError);
  }
  const invalid = readGrokBuildPromptUsage({ usage: { inputTokens: -1 } }, () => true);
  assert.equal(invalid.kind, 'invalid');
  for (const scenario of ['missing', 'delayed', 'wrong', 'wrong-phase', 'prior', 'immediate']) {
    const valid = scenario === 'prior' || scenario === 'immediate';
    const recorder = dispatched(valid ? grokBuildControlSchema : generic);
    if (scenario === 'prior') recorder.invalidate(controlReason('mismatch', 'observe', 'effort'));
    if (scenario === 'wrong-phase') recorder.invalidate(controlReason('mismatch', 'send', 'effort'));
    recorder.reported('promptResult', 'session/prompt', 'end_turn');
    recorder.reported('promptUsage', 'session/prompt._meta.usage', invalid);
    if (scenario === 'missing') assert.throws(() => parseGrokBuildControlReceipt(recorder.receipt()), TypeError);
    if (valid) recorder.invalidate(controlReason('mismatch', 'observe', 'promptUsage'));
    if (scenario === 'wrong') recorder.invalidate(controlReason('mismatch', 'observe', 'model'));
    recorder.settle('completed');
    if (scenario === 'delayed') recorder.invalidate(controlReason('mismatch', 'observe', 'promptUsage'));
    recorder.cleanup('confirmed');
    if (valid) assert.deepEqual(parseGrokBuildControlReceipt(recorder.receipt()), recorder.receipt(), scenario);
    else assert.throws(() => parseGrokBuildControlReceipt(recorder.receipt()), TypeError, scenario);
  }
});
