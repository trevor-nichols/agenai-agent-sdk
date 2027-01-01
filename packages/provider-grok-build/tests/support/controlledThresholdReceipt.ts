// ------------------------------------------------------------------------------------------------
//                controlledThresholdReceipt.ts - Grok launch and idle percentage evidence
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { ControlError, controlReason, createControlReceipt, parseControlReceipt } from '@agen-ai/provider-kit';

import { grokBuildControlSchema, parseGrokBuildControlReceipt } from '../../src/controlReceipt.js';

const field = 'autoCompactThresholdPercent';
const destination = 'session.auto_compact_threshold_percent';
const info = '_x.ai/session/info';
const roster = '_x.ai/sessions/list';
const sessionId = '7a27e6b0-a4b5-447a-8263-07c705fbada3';
const model = 'grok-fixture';
const { provider, fields, schemaRevision } = grokBuildControlSchema;
const generic = { provider, fields, schemaRevision };
type Mode = 'assigned' | 'reserved';

function start(percent: unknown, mode: Mode, schema = grokBuildControlSchema, required = false) {
  const identity = mode === 'assigned' ? { sessionIdentity: 'provider-assigned' } : { reservationId: sessionId, permissionMode: 'default' };
  return createControlReceipt(schema, {
    runtime: { version: 'fixture', route: 'api-key' }, launchId: 'launch', proposalRevision: 'revision',
    selection: { ...identity, model, samplingModel: model, ...(percent !== undefined && { [field]: percent }) },
    requireBeforeInput: required ? [field] : [],
  });
}

function opened(percent: number | undefined, mode: Mode, schema = grokBuildControlSchema) {
  const observer = start(percent, mode, schema, percent !== undefined);
  if (mode === 'reserved') observer.sent('permissionMode', 'launch.permissionMode', 'default');
  if (percent !== undefined) observer.sent(field, destination, percent);
  if (mode === 'reserved') observer.sent('reservationId', 'session/new._meta.sessionId', sessionId);
  observer.sent('model', 'session/new._meta.modelId', model);
  observer.bind({ sessionId });
  if (mode === 'assigned') observer.reported('sessionIdentity', roster, 'provider-assigned');
  else observer.reported('reservationId', info, sessionId);
  observer.reported('model', 'configOptions', model);
  observer.reported('samplingModel', info, model);
  return observer;
}

function dispatched(percent: number | undefined, mode: Mode, schema = grokBuildControlSchema) {
  const observer = opened(percent, mode, schema);
  if (percent !== undefined) observer.reported(field, info, percent);
  observer.reported('samplingModel', info, model);
  if (percent !== undefined) observer.reported(field, info, percent);
  observer.dispatch();
  observer.bind({ requestId: 'agenai-grok-5' });
  observer.bind({ turnId: 'agenai-turn-task' });
  return observer;
}

export function registerGrokBuildThresholdReceipts() {
  test('revision 5 distinguishes inherited compaction from an exact percentage on both identity paths', () => {
    for (const mode of ['assigned', 'reserved'] as const) {
      for (const value of [undefined, 0, 1, 65, 100]) {
        const wire = dispatched(value, mode).receipt();
        const replay = parseGrokBuildControlReceipt(JSON.parse(JSON.stringify(wire)));
        assert.equal(replay.fields.find(row => row.field === field)?.reason, value === undefined ? 'inherited' : 'confirmed');
        assert.deepEqual(replay, wire);
        const { schemaRevision: revision, ...untagged } = wire;
        assert.equal(revision, 5);
        assert.throws(() => parseGrokBuildControlReceipt({ ...wire, schemaRevision: 4 }), TypeError);
        assert.throws(() => parseGrokBuildControlReceipt(untagged), TypeError);
        assert.throws(() => parseGrokBuildControlReceipt({ ...wire, fields: wire.fields.filter(row => row.field !== field) }), TypeError);
      }
    }
    for (const value of [-0, -1, 101, 0.1, '65', true, null, NaN]) assert.throws(() => start(value, 'assigned'), TypeError);
    assert.throws(() => start(undefined, 'assigned', grokBuildControlSchema, true), TypeError);
  });

  test('replay requires the exact launch order and one percentage from each owned idle read', () => {
    const receipt = dispatched(65, 'reserved').receipt();
    const events = receipt.observations;
    const write = events.findIndex(fact => fact.kind === 'sent' && fact.field === field);
    const first = events.findIndex(fact => fact.kind === 'reported' && fact.field === field);
    const second = events.findLastIndex(fact => fact.kind === 'reported' && fact.field === field);
    const failures = [
      events.toSpliced(write, 1), events.toSpliced(first, 1), events.toSpliced(second, 1),
      events.toSpliced(write, 1).toSpliced(0, 0, events[write]),
      events.toSpliced(write, 1).toSpliced(write + 1, 0, events[write]),
      events.toSpliced(first, 1).toSpliced(first - 1, 0, events[first]),
      events.toSpliced(second, 1).toSpliced(first, 0, events[second]),
      events.toSpliced(first, 0, events[first]),
      events.toSpliced(second, 1).concat({ ...events[second], timing: 'during_run' }),
    ];
    for (const observations of failures) {
      // Each transcript still derives the same field outcomes. Only the Grok chronology rules reject it.
      const altered = parseControlReceipt(generic, { ...receipt, observations, revision: observations.length + 1 });
      assert.throws(() => parseGrokBuildControlReceipt(altered), TypeError);
    }
    const inherited = opened(undefined, 'assigned', generic);
    inherited.reported(field, info, 65);
    assert.throws(() => parseGrokBuildControlReceipt(inherited.receipt()), TypeError);
  });

  test('missing, malformed and changed percentages remain mismatches during refusal and cleanup', () => {
    for (const phase of ['open', 'send'] as const) for (const value of [undefined, 0, 66]) {
      const observer = opened(65, 'assigned');
      if (phase === 'send') {
        observer.reported(field, info, 65);
        observer.reported('samplingModel', info, model);
      }
      assert.throws(() => parseGrokBuildControlReceipt(observer.receipt()), TypeError);
      if (value === undefined) observer.conflict(field, info);
      else observer.reported(field, info, value);
      assert.throws(() => observer.reported(field, info, 65), TypeError);
      assert.throws(observer.dispatch, ControlError);
      observer.refuse(controlReason(value === undefined ? 'incomplete' : 'mismatch', phase, field));
      observer.cleanup('confirmed');
      const replay = parseGrokBuildControlReceipt(observer.receipt());
      assert.equal(replay.fields.find(row => row.field === field)?.outcome, 'mismatch');
    }
  });

  test('sparse claims can only contradict the percentage at an eligible point in the session', () => {
    const catalog = '_x.ai/models/list';
    for (const source of [roster, catalog, 'session/update', '_x.ai/session/update', '_x.ai/session_notification',
      '_x.ai/models/update', '_x.ai/queue/changed']) {
      const observer = opened(65, 'assigned');
      assert.throws(() => observer.conflict(field, source), TypeError);
      observer.reported(field, info, 65);
      observer.conflict(field, source);
      assert.equal(parseGrokBuildControlReceipt(observer.receipt()).fields.find(row => row.field === field)?.outcome, 'mismatch');
      assert.throws(() => observer.reported('samplingModel', info, model), TypeError);
      const forged = opened(65, 'assigned', generic);
      forged.reported(field, source, 65);
      assert.throws(() => parseGrokBuildControlReceipt(forged.receipt()), TypeError);
      const late = dispatched(65, 'assigned', generic);
      late.conflict(field, source);
      if (source === roster || source === catalog) assert.throws(() => parseGrokBuildControlReceipt(late.receipt()), TypeError);
      else assert.equal(parseGrokBuildControlReceipt(late.receipt()).fields.find(row => row.field === field)?.outcome, 'mismatch');
    }
    const reserved = opened(65, 'reserved', generic);
    reserved.reported(field, info, 65);
    reserved.conflict(field, roster);
    assert.throws(() => parseGrokBuildControlReceipt(reserved.receipt()), TypeError);
  });
}
