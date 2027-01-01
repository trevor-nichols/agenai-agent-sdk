// ------------------------------------------------------------------------------------------------
//                controlledReceiptSources.test.ts - Claude source policy and opaque launch evidence
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { controlReason, createControlReceipt } from '@agen-ai/provider-kit';

import { claudeCodeControlSchema, parseClaudeCodeControlReceipt } from '../src/controlReceipt.js';
import type { ClaudeCodeControlField } from '../src/controlTypes.js';
import { verifyClaudeCodeDelivery } from '../src/node/controls/options.js';
import { assertRevisionTwoClaudeCodeReplay } from './support/historicalControlReceipts.js';

const base = { model: 'sonnet', settingSources: [], strictMcpConfig: true, mcpServers: 'empty' } as const;
const registrations = {
  mcpServers: 'registered', inlineSettings: 'registered', plugins: 'registered',
  autoMemoryDirectory: 'registered', plansDirectory: 'registered',
} as const;
const requestId = 'ac917451-d521-46ce-a638-fa45b31421fd';
const sessionId = 'a1d227be-5a30-42e3-a5f4-f947c3d42ff7';
const { provider, fields, schemaRevision } = claudeCodeControlSchema;
const generic = { provider, fields, schemaRevision };
type Route = 'harness-login' | 'api-key';
type Options = Partial<Record<ClaudeCodeControlField, unknown>>;

const destinations: Partial<Record<ClaudeCodeControlField, string>> = {
  inlineSettings: 'queryOptions.settings',
  autoMemoryDirectory: 'queryOptions.settings.autoMemoryDirectory',
  plansDirectory: 'queryOptions.settings.plansDirectory',
};

function spawned(route: Route, options: Options, schema = claudeCodeControlSchema, requireBeforeInput: ClaudeCodeControlField[] = []) {
  const selection: Options = { ...base, ...options };
  const observer = createControlReceipt(schema, {
    launchId: 'launch', proposalRevision: 'revision', runtime: { version: 'fixture', route }, selection, requireBeforeInput,
  });
  for (const field of Object.keys(selection) as ClaudeCodeControlField[]) {
    if (field !== 'plugins') observer.sent(field, destinations[field] ?? 'queryOptions.' + field, selection[field]);
  }
  return observer;
}

function sent(route: Route, options: Options, schema = claudeCodeControlSchema, requireBeforeInput: ClaudeCodeControlField[] = []) {
  const observer = spawned(route, options, schema, requireBeforeInput);
  if ('plugins' in options) observer.sent('plugins', 'queryOptions.plugins', options.plugins);
  return observer;
}

function completed(route: Route, options: Options) {
  const observer = sent(route, options);
  if (options.plugins) observer.reported('pluginsApplied', 'initialize', true);
  observer.dispatch();
  observer.bind({ requestId });
  observer.bind({ sessionId });
  observer.reported('terminalSubtype', 'result', 'success');
  observer.settle('completed');
  observer.cleanup('confirmed');
  return observer.receipt();
}

test('revision 2 replays the historical registration inventory and permission modes without admitting new fields',
  assertRevisionTwoClaudeCodeReplay);

for (const route of ['harness-login', 'api-key'] as const) {
  test(`${route} preserves opaque registrations separately from plugin startup and effective behavior`, () => {
    const wire = completed(route, registrations);
    const receipt = parseClaudeCodeControlReceipt(JSON.parse(JSON.stringify(wire)));
    assert.deepEqual(receipt, wire);
    assert.equal(receipt.schemaRevision, 4);
    for (const field of Object.keys(registrations)) {
      const row = receipt.fields.find(item => item.field === field)!;
      assert.equal(row.selected, 'registered');
      assert.equal(row.earliest, 'unavailable');
      assert.equal(row.outcome, 'unavailable');
      const destination = destinations[row.field] ?? 'queryOptions.' + field;
      assert.deepEqual(receipt.observations.filter(event => 'field' in event && event.field === field),
        [{ kind: 'sent', timing: 'before_input', field, destination, value: 'registered' }]);
      assert.throws(() => sent(route, registrations, claudeCodeControlSchema, [row.field]), TypeError);
      const forged = wire.fields.map(entry => entry.field === field ? { ...entry, selected: 'private-identifier' } : entry);
      const observations = wire.observations.map(event => event.kind === 'sent' && event.field === field
        ? { ...event, value: 'private-identifier' } : event);
      assert.throws(() => parseClaudeCodeControlReceipt({ ...wire, fields: forged, observations }), TypeError);
    }
    assert.deepEqual(receipt.observations.filter(event => event.kind === 'reported' && event.field === 'pluginsApplied'),
      [{ kind: 'reported', timing: 'before_input', field: 'pluginsApplied', source: 'initialize', value: true }]);
    for (const field of Object.keys(destinations)) {
      const observations = wire.observations.map(event => event.kind === 'sent' && event.field === field
        ? { ...event, destination: 'queryOptions.' + field } : event);
      assert.throws(() => parseClaudeCodeControlReceipt({ ...wire, observations }), TypeError);
    }
    const { schemaRevision: _revision, ...untagged } = wire;
    assert.throws(() => parseClaudeCodeControlReceipt(untagged), TypeError);
    for (const incompatible of [2, 3, 5]) {
      assert.throws(() => parseClaudeCodeControlReceipt({ ...wire, schemaRevision: incompatible }), TypeError);
    }
    const omitted = parseClaudeCodeControlReceipt(completed(route, {}));
    assert.equal(omitted.fields.find(row => row.field === 'plugins')?.reason, 'inherited');
    assert.equal(omitted.fields.find(row => row.field === 'mcpServers')?.selected, 'empty');
    assert.ok(!omitted.observations.some(event => 'field' in event && event.field === 'pluginsApplied'));
  });
}

test('only signed-in receipts accept ordered, distinct source layers and strict MCP is independent', () => {
  const settingSources = ['local', 'project', 'user'];
  const wire = completed('harness-login', { settingSources, mcpServers: 'registered' });
  const replay = parseClaudeCodeControlReceipt(JSON.parse(JSON.stringify(wire)));
  assert.deepEqual(replay.fields.find(row => row.field === 'settingSources')?.selected, settingSources);
  assert.throws(() => parseClaudeCodeControlReceipt({ ...wire, runtime: { ...wire.runtime, route: 'api-key' } }), TypeError);
  const reordered = wire.observations.map(event => event.kind === 'sent' && event.field === 'settingSources'
    ? { ...event, value: settingSources.toReversed() } : event);
  assert.throws(() => parseClaudeCodeControlReceipt({ ...wire, observations: reordered }), TypeError);
  for (const source of settingSources) assert.throws(() => sent('api-key', { settingSources: [source] }), TypeError);
  for (const invalid of [['project', 'project'], ['managed'], ['user', null], 'user']) {
    assert.throws(() => sent('harness-login', { settingSources: invalid }), TypeError);
  }
  for (const options of [{ strictMcpConfig: false }, { strictMcpConfig: false, mcpServers: 'registered' },
    { mcpServers: {} }, { plugins: [] }, { inlineSettings: { env: {} } }, { autoMemoryDirectory: '/private/dir' },
    { plansDirectory: 'private-identifier' }, { pluginsApplied: true }]) {
    assert.throws(() => sent('harness-login', options), TypeError);
  }
});

test('only a positive initialize report for registered plugins admits input', () => {
  const options = { plugins: 'registered', persistSession: false };
  const beforeWrite = spawned('api-key', options);
  for (const applied of [true, false]) {
    assert.throws(() => beforeWrite.reported('pluginsApplied', 'initialize', applied), TypeError);
  }
  beforeWrite.refuse(controlReason('incomplete', 'open', 'plugins'));
  beforeWrite.cleanup('confirmed');
  const refusal = parseClaudeCodeControlReceipt(beforeWrite.receipt());
  assert.equal(refusal.send, 'refused');
  assert.deepEqual(refusal.observations.filter(event => event.kind === 'sent').map(event => event.field),
    [...Object.keys(base), 'persistSession']);

  // Even if every selected field is eventually delivered, initialize cannot precede the final spawn option.
  const written = sent('api-key', options).receipt();
  const observations = [...written.observations.slice(0, -2), ...written.observations.slice(-2).reverse()];
  assert.throws(() => parseClaudeCodeControlReceipt({ ...written, observations }), TypeError);
  assert.deepEqual(parseClaudeCodeControlReceipt(written), written);

  const required = sent('harness-login', { plugins: 'registered' }, claudeCodeControlSchema, ['pluginsApplied']);
  required.reported('pluginsApplied', 'initialize', true);
  required.dispatch();
  required.bind({ requestId });
  assert.equal(parseClaudeCodeControlReceipt(required.receipt()).send, 'dispatched');
  assert.throws(() => sent('harness-login', {}, claudeCodeControlSchema, ['pluginsApplied']), TypeError);
  for (const report of ['missing', 'negative', 'late', 'unsolicited', 'duplicate']) {
    const observer = sent('harness-login', report === 'unsolicited' ? {} : { plugins: 'registered' }, generic);
    if (report !== 'missing' && report !== 'late') observer.reported('pluginsApplied', 'initialize', report !== 'negative');
    if (report === 'duplicate') observer.reported('pluginsApplied', 'initialize', true);
    observer.dispatch();
    observer.bind({ requestId });
    if (report === 'late') observer.reported('pluginsApplied', 'initialize', true);
    assert.throws(() => parseClaudeCodeControlReceipt(observer.receipt()), TypeError, report);
  }
  for (const applied of [false, undefined]) {
    const observer = sent('api-key', { plugins: 'registered' });
    if (applied !== undefined) observer.reported('pluginsApplied', 'initialize', applied);
    assert.throws(() => observer.dispatch(), TypeError);
    observer.refuse(controlReason('incomplete', 'open', 'pluginsApplied'));
    observer.cleanup('confirmed');
    assert.equal(parseClaudeCodeControlReceipt(observer.receipt()).send, 'refused');
  }
});

test('both funding routes require separate initialize acknowledgments before dispatch', () => {
  for (const route of ['harness-login', 'api-key'] as const) {
    const selection = { ...base, inlineSettings: 'registered', settingsDelivery: 'initialize',
      mcpServers: 'registered', mcpServersDelivery: 'initialize' } as const;
    const observer = createControlReceipt(claudeCodeControlSchema, {
      launchId: 'launch', proposalRevision: 'revision', runtime: { version: 'fixture', route }, selection,
    });
    assert.throws(() => observer.sent('inlineSettings', 'queryOptions.settings', 'registered'), TypeError);
    for (const key of ['model', 'settingSources', 'strictMcpConfig', 'inlineSettings', 'settingsDelivery', 'mcpServers',
      'mcpServersDelivery'] as const) observer.sent(key, destinations[key] ?? 'queryOptions.' + key, selection[key]);
    assert.throws(() => observer.dispatch(), TypeError);
    const bound = { selection, observer };
    assert.throws(() => verifyClaudeCodeDelivery(bound, { mcp_servers_applied: true }), /incomplete/u);
    assert.throws(() => verifyClaudeCodeDelivery(bound, { settings_applied: 'true' }), /invalid/u);
    observer.reported('settingsApplied', 'initialize', true);
    assert.throws(() => observer.dispatch(), TypeError);
    observer.reported('mcpServersApplied', 'initialize', true);
    observer.dispatch();
    observer.bind({ requestId });
    const wire = observer.receipt();
    assert.deepEqual(parseClaudeCodeControlReceipt(wire), wire);
    for (const field of ['settingsApplied', 'mcpServersApplied']) {
      const observations = wire.observations.map(row => row.kind === 'reported' && row.field === field ? { ...row, value: false } : row);
      assert.throws(() => parseClaudeCodeControlReceipt({ ...wire, observations }), TypeError);
    }
  }
});

test('revision 3 keeps its original tool timing and cannot receive new transport facts', () => {
  const receipt = completed('harness-login', registrations);
  const added = new Set(['settingsDelivery', 'mcpServersDelivery', 'settingsApplied', 'mcpServersApplied']);
  const historical = {
    ...receipt, schemaRevision: 3,
    fields: receipt.fields.filter(row => !added.has(row.field)).map(row =>
      row.field === 'allowedTools' || row.field === 'disallowedTools' ? { ...row, earliest: 'unavailable' } : row),
  };
  assert.deepEqual(parseClaudeCodeControlReceipt(historical), historical);
  assert.throws(() => parseClaudeCodeControlReceipt({ ...historical, schemaRevision: 4 }), TypeError);
});
