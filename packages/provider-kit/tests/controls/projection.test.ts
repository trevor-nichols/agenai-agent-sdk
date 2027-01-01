// ------------------------------------------------------------------------------------------------
//                projection.test.ts - Frozen controls and exact host/direct selections
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  agentProtocolSerializedJsonBytes, parseAgentConfigurationRevisionId, parseAgentSessionConfigurationFor,
  type AgentSessionConfiguration,
} from '@agen-ai/agent-protocol';
import { AGENT_PROVIDER_EVIDENCE_BYTES_LIMIT } from '@agen-ai/agent-runtime';

import { snapshotControlData } from '../../src/controls/data.js';
import { buildControlConfiguration, projectControlConfiguration } from '../../src/controls/projection.js';
import { FIELD_BASE, catalog, entry, selectField } from '../fixtures/dependentOptions.js';

test('snapshots detach nested values without losing omission, false, zero, null or empty data', () => {
  const row = { enabled: false, threshold: 0, reset: null, list: [], options: {}, label: '' };
  const input = { primary: row, other: [row] };
  const copy = snapshotControlData(input);
  assert.deepEqual(copy, input);
  assert.ok(Object.isFrozen(copy) && Object.isFrozen(copy.other) && Object.isFrozen(copy.other[0]?.list));
  assert.throws(() => { copy.primary.threshold = 10; }, TypeError);
  input.primary.threshold = 20;
  assert.equal(copy.other[0]?.threshold, 0);
  assert.equal(Object.hasOwn(copy.primary, 'inherited'), false);
});

test('snapshots charge exact UTF-8 JSON bytes, including escapes, punctuation and repeated references', () => {
  const row = { 'é': ['🦊', '\n', '"', '\\', 1.25, false, null, [], {}] };
  const input = [row, row];
  const size = agentProtocolSerializedJsonBytes(input);
  assert.deepEqual(snapshotControlData(input, size), input);
  assert.throws(() => snapshotControlData(input, size - 1), RangeError);
  const exact = 'a'.repeat(AGENT_PROVIDER_EVIDENCE_BYTES_LIMIT - 2);
  assert.equal(snapshotControlData(exact), exact);
  assert.throws(() => snapshotControlData(exact + 'a'), RangeError);
  for (const invalid of [0, -1, NaN, Infinity, 1.5]) assert.throws(() => snapshotControlData({}, invalid), RangeError);
});

test('snapshots reject unsupported objects, hidden properties, unsafe keys and sparse arrays without invoking getters', () => {
  let reads = 0;
  const getter = { enumerable: true, get() { reads++; return true; } };
  const cycle: unknown[] = [];
  cycle.push(cycle);
  for (const bad of [
    undefined, Symbol(), BigInt(0), NaN, Infinity, () => null, new Date(), new Map(), Object.create({ inherited: true }),
    cycle, Array(1), Object.assign([], { extra: true }), Object.defineProperty([0], 0, getter),
    Object.defineProperty({}, 'enabled', getter), Object.defineProperty({}, 'hidden', { value: true }),
    { [Symbol()]: 'hidden' }, ...['', '__proto__', 'constructor', 'prototype', 'x'.repeat(129)].map(key => ({ [key]: true })),
  ]) {
    assert.throws(() => snapshotControlData({ nested: [bad] }), TypeError);
  }
  assert.equal(reads, 0);
});

test('snapshots bound nesting and ordinary collections while accepting an explicitly larger discovery menu', () => {
  let nested: unknown = true;
  for (let i = 0; i < 8; ++i) nested = [nested];
  assert.deepEqual(snapshotControlData(nested), nested);
  assert.throws(() => snapshotControlData([nested]), RangeError);
  const menu = Array.from({ length: 1_000 }, (_, i) => ({ model: String(i) }));
  assert.throws(() => snapshotControlData(menu.slice(0, 101)), RangeError);
  assert.deepEqual(snapshotControlData(menu, 512 * 1024), menu);
  assert.throws(() => snapshotControlData(Array(5_001).fill(null), 512 * 1024), RangeError);
});

// Under the new model only high is valid. It does not appear on the current model's flat menu.
const menu = catalog(
  { ...FIELD_BASE, key: 'budget', label: 'Budget', fieldKind: 'bounded_integer', minimum: 0, maximum: 3, currentValue: 2 },
  selectField('effort', 'low', ['low']),
  { ...FIELD_BASE, key: 'fixed', label: 'Fixed', fieldKind: 'boolean', currentValue: false, mutable: false },
  { ...FIELD_BASE, key: 'label', label: 'Label', fieldKind: 'bounded_text', maxLength: 10, multiline: false, currentValue: '' },
  { ...selectField('model', 'a', ['a', 'b']), revision: 9, options: [
    { optionId: 'a', label: 'A', dependentOptions: [entry('effort', ['low'])] },
    { optionId: 'b', label: 'B', dependentOptions: [entry('effort', ['high'])] },
  ] },
  { ...FIELD_BASE, key: 'web', label: 'Web', fieldKind: 'boolean', currentValue: true },
);
const choices = {
  budget: { fieldKind: 'bounded_integer', value: 0 },
  effort: 'high', model: 'b', web: { fieldKind: 'boolean', value: false },
} as const;
const revision = parseAgentConfigurationRevisionId('host-revision');

test('the host gets mutable effective values and direct callers retain the entire original valid selection', () => {
  const prepared = buildControlConfiguration(menu, choices);
  const projection = projectControlConfiguration(menu, prepared);
  assert.deepEqual(projection.catalog, menu);
  assert.deepEqual(projection.configuration, {
    ...choices, effort: { fieldKind: 'single_select', optionId: 'high' }, model: { fieldKind: 'single_select', optionId: 'b' },
    label: { fieldKind: 'bounded_text', value: '' },
  });
  assert.ok(Object.isFrozen(projection.configuration) && Object.isFrozen(projection.configuration.model));
  assert.deepEqual(parseAgentSessionConfigurationFor(menu, projection.sessionConfiguration), prepared);
  assert.ok(projection.match(prepared));
  const rebuilt = buildControlConfiguration(projection.catalog, projection.configuration);
  assert.notEqual(rebuilt.revision, prepared.revision);
  assert.deepEqual(projection.match(rebuilt), rebuilt);
  assert.ok(!projection.match(buildControlConfiguration(menu, {})));
  assert.ok(!projection.match(buildControlConfiguration(menu, { ...choices, budget: { fieldKind: 'bounded_integer', value: 1 } })));
});

test('field and catalog revisions, immutable values, joint options and omissions are checked on both paths', () => {
  const selected = buildControlConfiguration(menu, choices);
  assert.equal(selected.kind, 'selected');
  const projection = projectControlConfiguration(menu, selected);
  const { selections } = selected;
  const extra = { ...selected, extra: 'invalid' };
  for (const invalid of [
    { ...selected, catalogRevision: 2 },
    { ...selected, selections: selections.filter(s => s.key !== 'fixed') },
    { ...selected, selections: selections.filter(s => s.key !== 'label') },
    { ...selected, selections: selections.map(s => ({ ...s, fieldRevision: 1 })) },
    { ...selected, selections: selections.map(s => s.key === 'effort' ? { ...s, value: { fieldKind: 'single_select', optionId: 'low' } } : s) },
    { ...selected, selections: selections.map(s => s.key === 'fixed' ? { ...s, value: { fieldKind: 'boolean', value: true } } : s) },
    { ...selected, selections: [...selections, ...selections] },
    extra,
    { kind: 'managed', revision },
  ] satisfies AgentSessionConfiguration[]) {
    assert.throws(() => projectControlConfiguration(menu, invalid));
    assert.equal(projection.match(invalid), undefined);
  }
});

test('mutable provider inputs and returned native references cannot change the approved selection', () => {
  const selected = buildControlConfiguration(menu, choices);
  assert.equal(selected.kind, 'selected');
  const original = { ...selected, selections: [...selected.selections] };
  const catalogInput = structuredClone(menu);
  const projection = projectControlConfiguration(catalogInput, original);
  original.selections.length = 0;
  Reflect.set(catalogInput.fields[0]!, 'revision', 20);

  function assertFrozen(value: unknown) {
    if (value === null || typeof value !== 'object') return;
    assert.ok(Object.isFrozen(value));
    Object.values(value).forEach(assertFrozen);
  }
  assertFrozen(projection);
  const direct = projection.sessionConfiguration;
  assert.equal(direct.kind, 'selected');
  assert.equal(Reflect.set(direct.selections[0]!.value, 'value', 3), false);
  assert.equal(Reflect.set(projection.catalog.fields[0]!, 'revision', 20), false);
  assert.deepEqual(projection.catalog, menu);
  const supplied = structuredClone({ ...selected, revision });
  const accepted = projection.match(supplied);
  assertFrozen(accepted);
  assert.ok(Reflect.set(supplied.selections[0]!.value, 'value', 3));
  assert.deepEqual(accepted, { ...selected, revision });
  assert.ok(!projection.match(original));
});

test('building a configuration refuses unknown keys, immutable overrides and invalid defaults for a new model', () => {
  assert.throws(() => buildControlConfiguration(menu, { unknown: 'unknown' }));
  assert.throws(() => buildControlConfiguration(menu, { fixed: { fieldKind: 'boolean', value: false } }));
  assert.throws(() => buildControlConfiguration(menu, { model: 'b' }));
  assert.throws(() => buildControlConfiguration(menu, { effort: 'high' }));
  assert.throws(() => buildControlConfiguration(menu, { budget: { fieldKind: 'bounded_integer', value: 4 } }));
});

test('managed and empty selectable configurations stay distinct even on the same empty catalog', () => {
  const empty = catalog();
  const selected = buildControlConfiguration(empty, {});
  const managed = { kind: 'managed', revision } as const;
  const projection = projectControlConfiguration(empty, managed);
  assert.deepEqual(projection.configuration, {});
  assert.ok(projection.match({ ...managed, revision: selected.revision }));
  assert.ok(!projection.match(selected));
  assert.ok(!projectControlConfiguration(empty, selected).match(managed));
});
