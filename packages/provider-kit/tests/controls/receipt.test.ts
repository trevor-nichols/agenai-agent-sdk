// ------------------------------------------------------------------------------------------------
//                receipt.test.ts - Immutable native control evidence and portable replay
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { agentProtocolSerializedJsonBytes } from '@agen-ai/agent-protocol';
import { AGENT_PROVIDER_EVIDENCE_BYTES_LIMIT } from '@agen-ai/agent-runtime';

import {
  createControlReceipt, parseControlReceipt, type ControlFieldSpec, type ControlReceiptSpec,
} from '../../src/controls/receipt.js';
import { ControlError, controlReason } from '../../src/controls/types.js';

const model: ControlFieldSpec = {
  scope: 'session', earliest: 'before_input', sources: ['session.model', 'usage.model'], destinations: ['options.model'],
  accepts: value => value === 'one' || value === 'two',
};
const schema: ControlReceiptSpec<'fixture', 'model' | 'budget' | 'defaults'> = {
  provider: 'fixture',
  fields: {
    model,
    budget: {
      scope: 'turn', earliest: 'during_run', sources: ['turn.budget'], destinations: ['turn.input'],
      accepts: value => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0,
    },
    defaults: {
      scope: 'run', earliest: 'unavailable', sources: [], destinations: ['options.defaults'],
      accepts: () => true,
    },
  },
  validate: receipt => !receipt.runtime || receipt.runtime.route === 'scripted',
};
const proposal = {
  proposalRevision: 'rev-1', launchId: 'launch-1', runtime: { version: '2.1.0', route: 'scripted' },
  selection: { model: 'one' },
};
const replay = (value: unknown) => parseControlReceipt(schema, JSON.parse(JSON.stringify(value)));
const modelField = (value: ReturnType<typeof replay>) => value.fields.find(entry => entry.field === 'model');

test('a revision selects one complete inventory, including fields inherited by older proposals', () => {
  const expanded = {
    provider: 'fixture',
    schemaRevision: 2,
    fields: { ...schema.fields, extra: model },
  } as const;
  const parse = (value: unknown) => parseControlReceipt(expanded, value, schema);
  const historical = createControlReceipt(schema, proposal).receipt();
  const next = createControlReceipt(expanded, proposal);
  next.sent('model', 'options.model', 'one');
  next.reported('model', 'session.model', 'one');
  const current = next.receipt();
  assert.equal(current.schemaRevision, 2);
  assert.equal(current.revision, 3);
  assert.deepEqual(parse(historical), historical);
  assert.deepEqual(parse(current), current);
  assert.equal(current.fields.length, historical.fields.length + 1);
  const { schemaRevision, ...untagged } = current;
  for (const mixed of [
    untagged, { ...historical, schemaRevision }, { ...current, schemaRevision: 3 },
    { ...historical, version: 2 }, { ...current, fields: historical.fields },
    { ...historical, runtime: { ...proposal.runtime, route: 'different' } },
  ]) assert.throws(() => parse(mixed), /Invalid native control receipt/u);
  assert.throws(() => parseControlReceipt(expanded, historical));
  assert.throws(() => parseControlReceipt(schema, current));
  for (const revision of [0, 1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => createControlReceipt({ ...expanded, schemaRevision: revision }, proposal));
  }
});

test('a refusal with no inventory still uses exactly the named schema and its field vocabulary', () => {
  const expanded = { provider: 'fixture', schemaRevision: 2, fields: { ...schema.fields, extra: model } } as const;
  const refused = createControlReceipt(expanded, { refusal: controlReason('unsupported', 'prepare', 'extra') }).receipt();
  assert.deepEqual(refused.fields, []);
  assert.deepEqual(parseControlReceipt(expanded, refused, schema), refused);
  const { schemaRevision, ...untagged } = refused;
  assert.equal(schemaRevision, 2);
  assert.throws(() => parseControlReceipt(expanded, untagged, schema));
});

test('a native thinking token budget admits only a nonnegative integer, even through a permissive field', () => {
  const make = (budgetTokens: unknown) => createControlReceipt(schema, {
    ...proposal, selection: { defaults: { budgetTokens } },
  }).receipt();
  for (const count of [0, 2048]) assert.deepEqual(replay(make(count)), make(count));
  for (const other of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1, '2048', false, null, {}]) {
    assert.throws(() => make(other));
    assert.throws(() => replay(JSON.parse(JSON.stringify(make(2048)).replace('2048', JSON.stringify(other)))));
  }
});

test('receipts preserve nested values, absence and detached immutable snapshots', () => {
  const defaults = { flags: [false, null], values: [], limits: { maxTokens: 0 } };
  const { receipt, sent, reported, bind, dispatch } = createControlReceipt(schema, {
    ...proposal, selection: { defaults, budget: 0 }, requireBeforeInput: ['model'],
  });
  const initial = receipt();
  defaults.flags[0] = true;
  sent('defaults', 'options.defaults', { limits: { maxTokens: 0 }, values: [], flags: [false, null] });
  sent('budget', 'turn.input', 0);
  sent('model', 'options.model');
  reported('model', 'session.model', 'two');
  bind({ sessionId: 'sess-1' });
  dispatch();
  const current = receipt();
  assert.deepEqual(initial.ids, {});
  assert.equal(initial.revision, 1);
  assert.deepEqual(current.fields[1]?.selected, { flags: [false, null], values: [], limits: { maxTokens: 0 } });
  assert.equal(current.fields[0]?.selected, 0);
  assert.equal(Object.hasOwn(modelField(current)!, 'selected'), false);
  assert.equal(modelField(current)?.reason, 'inherited');
  assert.equal(Object.hasOwn(current.observations[2]!, 'value'), false);
  assert.notEqual(receipt(), current);
  assert.deepEqual(replay(current), current);
  function frozen(value: unknown) {
    if (typeof value !== 'object' || value === null) return;
    assert.ok(Object.isFrozen(value));
    Object.values(value).forEach(frozen);
  }
  frozen(current);
  frozen(replay(current));
});

test('private contradictions carry only their field and source and survive later corrections', () => {
  const observer = createControlReceipt(schema, proposal);
  observer.reported('model', 'session.model', 'one');
  observer.conflict('model', 'session.model');
  observer.reported('model', 'session.model', 'one');
  const saved = replay(observer.receipt());
  assert.equal(modelField(saved)?.outcome, 'mismatch');
  assert.deepEqual(saved.observations[1], { kind: 'conflict', timing: 'before_input', field: 'model', source: 'session.model' });
  assert.throws(() => observer.conflict('budget', 'turn.budget'));
  assert.throws(() => observer.conflict('model', 'unregistered'));
  assert.throws(observer.dispatch, (error: unknown) => error instanceof ControlError && error.reason.code === 'mismatch');
});

test('only an actual pre-input report satisfies a requirement, conflicts prohibit dispatch', () => {
  for (const field of ['budget', 'defaults'] as const) {
    assert.throws(() => createControlReceipt(schema, { ...proposal, requireBeforeInput: [field] }));
  }
  const observer = createControlReceipt(schema, { ...proposal, requireBeforeInput: ['model'] });
  observer.sent('model', 'options.model', 'one');
  assert.throws(observer.dispatch, (error: unknown) => error instanceof ControlError && error.reason.code === 'incomplete');
  observer.reported('model', 'session.model', 'two');
  observer.reported('model', 'session.model', 'one');
  assert.throws(observer.dispatch, (error: unknown) => error instanceof ControlError && error.reason.code === 'mismatch');
  observer.refuse(controlReason('mismatch', 'send', 'model'));
  observer.cleanup('owed');
  observer.reported('model', 'session.model', 'one');
  observer.cleanup('confirmed');
  const refused = replay(observer.receipt());
  assert.equal(refused.send, 'refused');
  assert.equal(modelField(refused)?.outcome, 'mismatch');
  assert.equal(refused.observations.at(-2)?.timing, 'cleanup');
  assert.throws(observer.dispatch);
});

test('refusal without a launch has no assigned IDs, invalidation preserves the last send state', () => {
  const rejection = createControlReceipt(schema, { refusal: controlReason('unsupported', 'prepare', 'budget') });
  const refused = replay(rejection.receipt());
  assert.equal(refused.launchId, undefined);
  assert.deepEqual(refused.ids, {});
  assert.throws(() => rejection.bind({ requestId: 'fake' }));
  assert.throws(() => replay({ ...refused, ids: { sessionId: 'fake' } }));
  const observer = createControlReceipt(schema, proposal);
  observer.invalidate(controlReason('stale', 'open'));
  assert.equal(replay(observer.receipt()).send, 'prepared');
  assert.throws(observer.dispatch);
  observer.refuse(controlReason('denied', 'open', 'model'));
  assert.equal(modelField(replay(observer.receipt()))?.outcome, 'rejected');
});

test('uncertain delivery, cancel, child and retry facts survive terminal and cleanup independently', () => {
  const observer = createControlReceipt(schema, { ...proposal, selection: { ...proposal.selection, budget: 0 } });
  observer.bind({ sessionId: 'parent' });
  observer.reported('model', 'session.model', 'one');
  observer.dispatch();
  assert.throws(observer.dispatch);
  observer.bind({ turnId: 'turn-1', runId: 'run-1', requestId: 'req-1' });
  assert.throws(() => observer.bind({ turnId: 'turn-2' }));
  assert.throws(() => observer.child('parent'));
  observer.child('child');
  observer.retry();
  observer.reroute('one', 'two');
  observer.used('budget', 'turn.budget', 0);
  observer.uncertain();
  observer.cancel();
  assert.equal(replay(observer.receipt()).send, 'uncertain');
  observer.settle('completed');
  const completed = replay(observer.receipt());
  assert.equal(completed.fields[0]?.outcome, 'unavailable');
  assert.equal(modelField(completed)?.outcome, 'matched');
  observer.used('model', 'usage.model', 'two');
  observer.reported('model', 'session.model', 'one');
  observer.cleanup('owed');
  const owed = observer.receipt();
  observer.cleanup('confirmed');
  const after = replay(observer.receipt());
  assert.equal(owed.cleanup, 'owed');
  assert.equal(after.cleanup, 'confirmed');
  assert.equal(after.terminal, 'completed');
  assert.equal(after.canceled, true);
  assert.equal(after.ids.sessionId, 'parent');
  assert.equal(modelField(after)?.outcome, 'mismatch');
  assert.equal(after.observations.at(-3)?.timing, 'after_terminal');
  assert.throws(() => observer.settle('failed'));
  assert.throws(() => observer.cleanup('owed'));
});

test('offline verification rejects inconsistent IDs, state, timing, vocabulary and provider facts', () => {
  const observer = createControlReceipt(schema, proposal);
  observer.bind({ sessionId: 'one' });
  observer.reported('model', 'session.model', 'one');
  observer.dispatch();
  observer.settle('expired');
  const value = observer.receipt();
  const [binding, report, dispatch, terminal] = value.observations;
  const bad = [
    { version: 2 }, { provider: 'other' }, { extra: 1 }, { revision: 0 }, { runtime: { ...value.runtime, route: 'other' } },
    { ids: { sessionId: 'two' } }, { send: 'uncertain' }, { terminal: 'failed' }, { overflow: true },
    { fields: value.fields.slice(1) }, { fields: [...value.fields, modelField(value)] },
    { fields: value.fields.map(field => ({ ...field, required: true })) },
    { observations: [binding, dispatch, report, terminal] }, { observations: [binding, terminal, dispatch] },
    ...[{ timing: 'during_run' }, { value: 'two' }, { source: 'other' }, { value: false }, { extra: 0 }].map(
      edit => ({ observations: [binding, { ...report, ...edit }, dispatch, terminal] })),
  ];
  assert.deepEqual(replay(value), value);
  for (const change of bad) assert.throws(() => replay({ ...value, ...change }), TypeError);
});

test('readers reject accessors, non-data values, credentials and private settings without echoing them', () => {
  let called = false;
  const getter = { get hidden() { called = true; return true; } };
  const cycle: Record<string, unknown> = {};
  cycle.self = cycle;
  const reader = createControlReceipt(schema, proposal);
  assert.throws(() => parseControlReceipt(schema, { ...reader.receipt(), ...{ nested: getter } }));
  for (const defaults of [
    getter, cycle, new Date(), Array(2), NaN, -0, undefined, '\ud800', Symbol('bad'), () => null,
    { path: 'home' }, { env: {} }, { apiKey: 'private' }, 'Bearer private', '/private/file', 'C:\\private\\file',
    { nested: { signed: 'https://private' } }, '--option=private',
  ]) {
    assert.throws(() => createControlReceipt(schema, { ...proposal, selection: { defaults } }),
      { name: 'TypeError', message: 'Invalid native control receipt.' });
  }
  assert.equal(called, false);
});

test('detail overflow invalidates proof, preserving bounded terminal and cleanup capacity', () => {
  const large = 'é'.repeat(1000);
  assert.throws(() => createControlReceipt(schema, { ...proposal, selection: { defaults: Array(11).fill(large) } }));
  const observer = createControlReceipt(schema, proposal);
  for (let i = 0; i < 105; i++) observer.reported('model', 'session.model', 'one');
  assert.equal(modelField(replay(observer.receipt()))?.reason, 'overflow');
  observer.reported('model', 'session.model', 'two');
  assert.equal(modelField(replay(observer.receipt()))?.reason, 'conflict');
  assert.throws(observer.dispatch);
  observer.refuse(controlReason('incomplete', 'send'));
  observer.cleanup('confirmed');
  assert.equal(replay(observer.receipt()).overflow, true);

  const loose = { provider: 'fixture', fields: { model: { ...model, accepts: () => true } } };
  const running = createControlReceipt(loose, proposal);
  running.dispatch();
  running.reported('model', 'session.model', 'two');
  for (let i = 0; i < 15; i++) running.used('model', 'usage.model', large);
  running.uncertain();
  running.settle('failed');
  running.cleanup('owed');
  running.cleanup('confirmed');
  const result = parseControlReceipt(loose, running.receipt());
  assert.equal(result.overflow, true);
  assert.equal(result.fields[0]?.outcome, 'mismatch');
  assert.equal(result.terminal, 'failed');
  assert.equal(result.cleanup, 'confirmed');
  assert.ok(agentProtocolSerializedJsonBytes(result) <= AGENT_PROVIDER_EVIDENCE_BYTES_LIMIT);
});
