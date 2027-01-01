// ------------------------------------------------------------------------------------------------
//                variants.test.ts - Cursor catalog identity, complete tuples and closed preparation
// ------------------------------------------------------------------------------------------------

import './support/isolatedHome.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { parseAgentSessionId } from '@agen-ai/agent-protocol';
import { ControlError } from '@agen-ai/provider-kit';
import { snapshotControlData } from '@agen-ai/provider-kit/node';

import type { CursorControlField, CursorControlMenu, CursorControlModelRow, CursorControlSelection } from '../src/index.js';
import { readSelections } from '../src/node/configuration.js';
import { prepareCursorControls } from '../src/node/controlPreparation.js';
import { createCursorCredentialGuard } from '../src/node/credentials.js';
import { createCursorDisplay } from '../src/node/display.js';
import { readCursorControlCatalog } from '../src/node/variants.js';

const model = { id: 'tern-2' };
const plain = { id: 'other', displayName: 'Other' };
const router = { id: 'route', displayName: 'Router', aliases: ['auto'] };
const params = (fast = 'false', context = 'standard') => [{ id: 'fast', value: fast }, { id: 'context', value: context }];
const standard = { displayName: 'Standard', isDefault: true, isMaxMode: false, params: params().reverse() };
const fast = { displayName: 'Fast', isDefault: false, params: params('true') };
const extended = { displayName: 'Extended', isMaxMode: true, params: params('false', 'extended') };
const row = {
  ...model, displayName: 'Tern', aliases: ['tern'],
  parameters: [
    { id: 'fast', displayName: 'Fast', values: [{ value: 'true' }, { value: 'false' }] },
    { id: 'context', values: [{ value: 'standard', displayName: 'Standard' }, { value: 'extended' }] },
  ],
  variants: [standard, fast, extended],
};

function discover(rows: unknown = [row], sandbox = false) {
  const guard = createCursorCredentialGuard({ kind: 'stored_login', inheritedApiKey: undefined }, {}, undefined, 'declared-only');
  try {
    return readCursorControlCatalog(rows, createCursorDisplay(guard, {}), sandbox).menu;
  } finally { guard.release(); }
}

function prepare(menu: CursorControlMenu, selection: unknown, requireBeforeInput: CursorControlField[] = []) {
  return prepareCursorControls({
    menu, selection: snapshotControlData(selection) as CursorControlSelection, requireBeforeInput,
    sessionId: parseAgentSessionId('approved'),
  });
}

function reason(code: string, phase = 'discover') {
  return (error: unknown) => error instanceof ControlError && error.reason.code === code && error.reason.phase === phase;
}

test('a concrete canonical model survives missing Auto, routing identities are never launch choices', () => {
  for (const rows of [[row], [router, row], [row, { id: 'auto', displayName: 'Auto' }]]) {
    const menu = discover(rows);
    assert.deepEqual(menu.models, [row]);
    assert.deepEqual(prepare(menu, { model }, ['model']).fields, { model });
    for (const id of ['auto', 'route', 'tern', 'unknown', 'cursor-default']) {
      assert.throws(() => prepare(menu, { model: { id } }), ControlError);
    }
  }
  assert.throws(() => discover([]), reason('unknown'));
  const shadow = { ...plain, aliases: [row.id] };
  for (const rows of [[row, row], [row, shadow], [shadow, row], [{ ...row, aliases: [row.id] }],
    [router, { ...row, aliases: ['auto'] }], [{ ...row, aliases: ['auto', 'auto'] }]]) {
    assert.throws(() => discover(rows), reason('ambiguous'));
  }
  const shared = discover([{ ...plain, aliases: ['tern', 'tern'] }, row], true);
  assert.deepEqual(shared.models.map(item => [item.id, item.aliases]), [[plain.id, ['tern', 'tern']], [row.id, ['tern']]]);
  for (const { id } of shared.models) assert.deepEqual(prepare(shared, { model: { id } }).fields.model, { id });
  assert.throws(() => prepare(shared, { model: { id: 'tern' } }), reason('unsupported', 'prepare'));
});

test('Cursor routing IDs and aliases exclude their row without hiding concrete models or parameter values', () => {
  const concrete = {
    ...plain, id: 'tern-router', parameters: [{ id: 'context', values: [{ value: 'default' }] }],
    variants: [{ displayName: 'Default', params: [{ id: 'context', value: 'default' }] }],
  };
  for (const token of ['auto', 'Auto-Smart', 'default', 'ROUTER', 'cursor-default']) {
    for (const routed of [{ ...plain, id: token }, { ...plain, aliases: [token] }]) {
      const menu = discover([routed, concrete], true);
      assert.deepEqual(menu.models.map(entry => entry.id), [concrete.id]);
      assert.deepEqual(menu.exclusions, [{ field: 'model', modelId: routed.id, reason: 'unsupported' }]);
      assert.throws(() => prepare(menu, { model: { id: routed.id } }), reason('unsupported', 'prepare'));
      assert(prepare(menu, { model: { id: concrete.id, params: concrete.variants[0]!.params } }));
    }
  }
  assert.throws(() => discover([{ ...plain, id: 'default' }, { ...row, aliases: ['default'] }]), reason('ambiguous'));
});

test('write order, explicit false and omitted defaults survive the sorted host projection', () => {
  const menu = discover();
  const choice = { model: { ...model, params: params(), maxMode: false }, autoReview: false, mode: 'plan' };
  const launch = prepare(menu, choice);
  assert.deepEqual(launch.fields, choice);
  assert.equal(launch.interactionMode, 'plan');
  assert.deepEqual([...readSelections(launch.sessionConfiguration)], [
    ['auto-review', 'disabled'], ['model', model.id], ['model-param.context', 'standard'], ['model-param.fast', 'false'],
  ]);
  assert(launch.catalog.fields.every(field => field.fieldKind === 'single_select' && field.options.length === 1));
  const defaults = prepare(menu, { model });
  assert.equal(defaults.interactionMode, 'default');
  assert.deepEqual([...readSelections(defaults.sessionConfiguration)], [['model', model.id]]);
  assert.deepEqual(defaults.fields, { model });
  const simple = discover([plain]);
  for (const bare of [{ id: plain.id }, { id: plain.id, params: [] }, { id: plain.id, maxMode: false }]) {
    assert.deepEqual(prepare(simple, { model: bare }).fields.model, bare);
  }
  assert.throws(() => prepare(simple, { model: { id: plain.id, maxMode: true } }), ControlError);
});

test('only complete advertised combinations resolve, with explicit consent for a Max-only tuple', () => {
  const menu = discover();
  const max = { ...model, params: extended.params, maxMode: true };
  assert.deepEqual(prepare(menu, { model: max }).fields.model, max);
  for (const input of [
    { params: extended.params }, { params: extended.params, maxMode: false }, { params: params(), maxMode: true },
    { params: params('true', 'extended') }, { params: params('true', 'extended'), maxMode: true },
    { params: [] }, { params: params().slice(1) }, { params: params('FALSE') },
    { params: [params()[0], params()[0]] }, { params: [{ id: 'fast', value: false }, params()[1]] },
    { maxMode: 'false' }, { maxMode: true }, { params: params(), extra: true },
  ]) assert.throws(() => prepare(menu, { model: { ...model, ...input } }), ControlError);
  const noDefault = discover([{ ...row, variants: [fast, extended] }]);
  assert.throws(() => prepare(noDefault, { model }), reason('unsupported', 'prepare'));
  assert.deepEqual(prepare(noDefault, { model: max }).fields.model, max);
  const maxDefault = discover([{ ...row, variants: [{ ...extended, isDefault: true }] }]);
  assert.throws(() => prepare(maxDefault, { model }), ControlError);
  assert.deepEqual(prepare(maxDefault, { model: { ...model, maxMode: true } }).fields.model, { ...model, maxMode: true });
});

test('invalid domains and ambiguous variants exclude the whole affected model without inventing alternatives', () => {
  const duplicate = { ...standard, isDefault: false, params: params() };
  for (const [code, cases] of [
    ['ambiguous', [
      { parameters: [...row.parameters, row.parameters[0]] },
      { parameters: [{ id: 'fast', values: [{ value: 'x' }, { value: 'x' }] }] },
      { variants: [standard, duplicate] }, { variants: [standard, { ...duplicate, isMaxMode: true }] },
      { variants: [standard, { ...fast, isDefault: true }] },
    ]],
    ['incomplete', [
      { parameters: [] }, { parameters: null }, { parameters: [{ id: 'fast', values: [] }] },
      { variants: [] }, { variants: null }, { variants: [{ ...fast, params: [params()[0], params()[0]] }] },
      { variants: [{ ...fast, params: params('other') }] }, { variants: [{ ...fast, params: params().slice(1) }] },
      { variants: [{ ...fast, isMaxMode: 'false' }] }, { variants: [{ ...standard, isDefault: 1 }] },
      { displayName: 'a'.repeat(201) }, { variants: [standard, { ...fast, displayName: '' }] },
    ]],
  ] as const) {
    for (const change of cases) {
      const menu = discover([{ ...row, ...change }, plain], true);
      assert.deepEqual(menu.models.map(entry => entry.id), [plain.id]);
      assert.deepEqual(menu.exclusions, [{ field: 'model', modelId: row.id, reason: code }]);
      assert.throws(() => prepare(menu, { model }), reason(code, 'prepare'));
    }
  }
  const missing = discover([{ ...model, displayName: 'Tern', parameters: row.parameters }]);
  assert.throws(() => prepare(missing, { model }), reason('incomplete', 'prepare'));
});

test('catalog data is bounded, detached before policy calls and checked again after the last callback', () => {
  let calls = 0;
  assert.throws(() => discover([{ get id() { calls++; return 'hidden'; } }]), reason('incomplete'));
  assert.equal(calls, 0);
  for (const input of [null, [{ ...plain, id: 'x'.repeat(161) }], [{ ...plain, aliases: ['a/b'] }],
    [ { ...plain, aliases: Array(101).fill('a') } ], Array(101).fill(row), [{ ...plain, description: 'x'.repeat(1024 * 1024) }]]) {
    assert.throws(() => discover(input), reason('incomplete'));
  }
  const guard = createCursorCredentialGuard({ kind: 'stored_login', inheritedApiKey: undefined }, {});
  guard.share('variants-isolated');
  try {
    const original = structuredClone(row);
    const display = createCursorDisplay(guard, { displayPolicy(value) { original.variants.length = 0; return value; } });
    const { source, menu } = readCursorControlCatalog([original], display, false);
    assert.deepEqual(source, [row]);
    assert.deepEqual(menu.models, [row]);
    assert.equal(original.variants.length, 0);
    assert(Object.isFrozen(menu.models[0]?.variants[0]?.params[0]));
    assert(Object.isFrozen(source));
    const late = createCursorDisplay(guard, { displayPolicy(value) {
      if (value === plain.displayName) guard.recordLoginKey(row.id);
      return value;
    } });
    assert.throws(() => readCursorControlCatalog([row, plain], late, true), reason('denied'));
  } finally { guard.release(); }
});

test('Battle Bots can impose 16/64/64 limits independently of the SDK collection and host selector bounds', () => {
  function allowed(entry: CursorControlModelRow) {
    return entry.parameters.length <= 16 && entry.parameters.every(p => p.values.length <= 64) && entry.variants.length <= 64;
  }
  function fixture(count: number, values: number, variants: number) {
    const parameters = Array.from({ length: count }, (_, index) => ({
      id: 'p' + index, values: Array.from({ length: values }, (_, i) => ({ value: String(i) })),
    }));
    return { ...plain, parameters, variants: Array.from({ length: variants }, (_, index) => ({
      displayName: 'Variant ' + index, params: parameters.map(({ id }, i) => ({ id, value: String(i ? Math.floor(index / values) : index % values) })),
    })) };
  }
  for (const [count, values, variants, expected] of [
    [16, 64, 64, true], [17, 64, 64, false], [16, 65, 64, false], [16, 64, 65, false],
  ] as const) {
    const entry = discover([fixture(count, values, variants)]).models[0];
    assert(entry);
    assert.equal(allowed(entry), expected);
    assert(prepare(discover([entry]), { model: { id: entry.id, params: entry.variants.at(-1)?.params } }));
  }
  for (const input of [fixture(99, 1, 1), fixture(2, 101, 1), fixture(2, 64, 101)]) {
    assert.equal(discover([input]).exclusions[0]?.reason, 'incomplete');
  }
});

test('filters are independent, omitted and empty remain distinct, and no additional controls are accepted', () => {
  const menu = discover();
  const selection = { model, tools: ['webFetch', 'task'], disallowedTools: ['task'], settingSources: [],
    autoReview: true, sandboxEnabled: false, enableAgentRetries: false, mode: 'agent' };
  assert.deepEqual(prepare(menu, selection).fields, selection);
  const empty = { model, tools: [], disallowedTools: [] };
  assert.deepEqual(prepare(menu, empty).fields, empty);
  for (const extra of [
    { tools: ['unknown'] }, { tools: ['shell', 'shell'] }, { disallowedTools: ['x'] }, { disallowedTools: ['task', 'task'] },
    { settingSources: ['project', 'project'] }, { settingSources: ['all'] }, { settingSources: [false] }, { tools: null },
    { autoReview: 'enabled' }, { enableAgentRetries: 0 }, { sandboxEnabled: 1 }, { mode: 'default' }, { mode: 'ask' },
    { teamId: 2 }, { cursorTeamId: 2 }, { local: {} }, { toolInventory: [] }, { subagentInherit: true }, { maxMode: true },
  ]) assert.throws(() => prepare(menu, { model, ...extra }), reason('invalid', 'prepare'));
  assert.throws(() => prepare(menu, {}), reason('invalid', 'prepare'));
  assert.throws(() => prepare(menu, { model, sandboxEnabled: true }), reason('unsupported', 'prepare'));
  assert.equal(prepare(discover([row], true), { model, sandboxEnabled: true }).fields.sandboxEnabled, true);
  for (const field of ['tools', 'disallowedTools', 'settingSources', 'autoReview', 'sandboxEnabled', 'enableAgentRetries',
    'mode', 'toolInventory'] as const) {
    assert.throws(() => prepare(menu, selection, [field]), reason('unsupported', 'prepare'));
  }
});
