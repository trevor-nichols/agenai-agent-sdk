// ------------------------------------------------------------------------------------------------
//                historicalControlReceipts.ts - Offline Claude Code receipts from earlier 0.5.5 candidates
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';

import { parseClaudeCodeControlReceipt } from '../../src/index.js';

// Keep the original scripted query independent of the current writer, schema and field list.
const requestId = 'ac917451-d521-46ce-a638-fa45b31421fd';
const sessionId = 'a1d227be-5a30-42e3-a5f4-f947c3d42ff7';
const inherited = { scope: 'session', earliest: 'unavailable', required: false, outcome: 'unavailable', reason: 'inherited' };
const startup = { ...inherited, earliest: 'before_input' };
const running = { ...inherited, earliest: 'during_run' };
const turn = { ...running, scope: 'turn' };
const sent = { ...inherited, reason: 'missing' };
const matched = { ...startup, outcome: 'matched', reason: 'confirmed' };

const receipt = {
  version: 1, provider: 'claude_code', revision: 19, ids: { requestId, sessionId },
  runtime: { route: 'harness-login', version: '0.3.358', executableVersion: '2.1.358' },
  proposalRevision: 'revision', launchId: 'launch', send: 'settled', terminal: 'completed',
  cleanup: 'confirmed', canceled: false, overflow: false,
  fields: [
    { field: 'activeModel', ...turn },
    { field: 'allowedTools', ...inherited },
    { field: 'autoCompactEnabled', ...startup },
    { field: 'autoCompactThreshold', ...startup },
    { field: 'autoMemoryEnabled', ...inherited },
    { field: 'compaction', ...inherited },
    { field: 'currentMode', ...running },
    { field: 'disallowedTools', ...inherited },
    { field: 'effort', ...matched, required: true, selected: 'high' },
    { field: 'executionLimits', ...inherited },
    { field: 'fastMode', ...inherited },
    { field: 'fastModeState', ...startup },
    { field: 'hooks', ...startup },
    { field: 'hooksApplied', ...startup },
    { field: 'mcpServers', ...sent, selected: 'empty' },
    { field: 'mcpStatus', ...running },
    { field: 'model', ...matched, earliest: 'during_run', selected: 'sonnet' },
    { field: 'nextMessageEffort', ...running },
    { field: 'permissionMode', ...matched, selected: 'default' },
    { field: 'permissionRules', ...startup },
    { field: 'persistSession', ...sent, selected: false },
    { field: 'settingSources', ...sent, selected: [] },
    { field: 'strictMcpConfig', ...sent, selected: true },
    { field: 'terminalReason', ...turn },
    { field: 'terminalSubtype', ...turn },
    { field: 'thinking', ...inherited },
    { field: 'toolInventory', ...running },
    { field: 'tools', ...inherited },
  ],
  observations: [
    { kind: 'sent', timing: 'before_input', field: 'model', destination: 'queryOptions.model', value: 'sonnet' },
    { kind: 'sent', timing: 'before_input', field: 'settingSources', destination: 'queryOptions.settingSources', value: [] },
    { kind: 'sent', timing: 'before_input', field: 'strictMcpConfig', destination: 'queryOptions.strictMcpConfig', value: true },
    { kind: 'sent', timing: 'before_input', field: 'mcpServers', destination: 'queryOptions.mcpServers', value: 'empty' },
    { kind: 'sent', timing: 'before_input', field: 'effort', destination: 'queryOptions.effort', value: 'high' },
    { kind: 'sent', timing: 'before_input', field: 'permissionMode', destination: 'queryOptions.permissionMode', value: 'default' },
    { kind: 'sent', timing: 'before_input', field: 'persistSession', destination: 'queryOptions.persistSession', value: false },
    { kind: 'reported', timing: 'before_input', field: 'permissionMode', source: 'initialize', value: 'default' },
    { kind: 'reported', timing: 'before_input', field: 'effort', source: 'settings', value: 'high' },
    { kind: 'dispatch', timing: 'before_input' },
    { kind: 'bind', timing: 'during_run', ids: { requestId } },
    { kind: 'bind', timing: 'during_run', ids: { sessionId } },
    { kind: 'reported', timing: 'during_run', field: 'activeModel', source: 'system/init', value: 'claude-sonnet-4-6' },
    { kind: 'reported', timing: 'during_run', field: 'model', source: 'system/init', value: 'sonnet' },
    { kind: 'reported', timing: 'during_run', field: 'terminalSubtype', source: 'result', value: 'success' },
    { kind: 'reported', timing: 'during_run', field: 'terminalReason', source: 'result', value: 'completed' },
    { kind: 'settle', timing: 'during_run', outcome: 'completed' },
    { kind: 'cleanup', timing: 'after_terminal', status: 'confirmed' },
  ],
};

export function assertHistoricalClaudeCodeReplay(): void {
  const parsed = parseClaudeCodeControlReceipt(JSON.parse(JSON.stringify(receipt)));
  assert.deepEqual(parsed, receipt);
  assert.ok(Object.isFrozen(parsed.fields));
  const extra = { field: 'structuredOutput', ...turn };
  for (const change of [
    { version: 999 }, { schemaRevision: 1 }, { schemaRevision: 2 }, { schemaRevision: 3 }, { schemaRevision: 999 },
    { revision: 20 }, { ids: { requestId, sessionId: requestId } }, { raw: 'private' },
    { fields: receipt.fields.slice(1) },
    { fields: receipt.fields.flatMap(row => row.field === 'terminalReason' ? [extra, row] : [row]) },
    { fields: receipt.fields.map(row => row.field === 'terminalReason' ? extra : row) },
    // Even a consistent source selection and write cannot expand the historical empty-source contract.
    {
      fields: receipt.fields.map(row => row.field === 'settingSources' ? { ...row, selected: ['project'] } : row),
      observations: receipt.observations.map(row => row.field === 'settingSources' ? { ...row, value: ['project'] } : row),
    },
    {
      fields: receipt.fields.map(row => row.field === 'mcpServers' ? { ...row, selected: 'registered' } : row),
      observations: receipt.observations.map(row => row.field === 'mcpServers' ? { ...row, value: 'registered' } : row),
    },
  ]) assert.throws(() => parseClaudeCodeControlReceipt({ ...receipt, ...change }), TypeError);
}

// A complete source-registration receipt. The native permission mode was inherited and
// only reported on the primary stream. Keep the inventory independent of later writers.
const registered = { ...sent, selected: 'registered' };
const revisionTwo = {
  ...receipt, schemaRevision: 2, revision: 17,
  fields: [
    { field: 'activeModel', ...turn },
    { field: 'allowedTools', ...inherited },
    { field: 'autoCompactEnabled', ...startup },
    { field: 'autoCompactThreshold', ...startup },
    { field: 'autoMemoryDirectory', ...registered },
    { field: 'autoMemoryEnabled', ...inherited },
    { field: 'compaction', ...inherited },
    { field: 'currentMode', ...running },
    { field: 'disallowedTools', ...inherited },
    { field: 'effort', ...startup },
    { field: 'executionLimits', ...inherited },
    { field: 'fastMode', ...inherited },
    { field: 'fastModeState', ...startup },
    { field: 'hooks', ...startup },
    { field: 'hooksApplied', ...startup },
    { field: 'inlineSettings', ...registered },
    { field: 'mcpServers', ...registered },
    { field: 'mcpStatus', ...running },
    { field: 'model', ...running, selected: 'sonnet', reason: 'missing' },
    { field: 'nextMessageEffort', ...running },
    { field: 'permissionMode', ...startup },
    { field: 'permissionRules', ...startup },
    { field: 'persistSession', ...inherited },
    { field: 'plansDirectory', ...registered },
    { field: 'plugins', ...registered },
    { field: 'pluginsApplied', ...startup, required: true },
    { field: 'settingSources', ...sent, selected: ['user', 'project'] },
    { field: 'strictMcpConfig', ...sent, selected: true },
    { field: 'terminalReason', ...turn },
    { field: 'terminalSubtype', ...turn },
    { field: 'thinking', ...inherited },
    { field: 'toolInventory', ...running },
    { field: 'tools', ...inherited },
  ],
  observations: [
    { kind: 'sent', timing: 'before_input', field: 'model', destination: 'queryOptions.model', value: 'sonnet' },
    { kind: 'sent', timing: 'before_input', field: 'settingSources', destination: 'queryOptions.settingSources', value: ['user', 'project'] },
    { kind: 'sent', timing: 'before_input', field: 'strictMcpConfig', destination: 'queryOptions.strictMcpConfig', value: true },
    { kind: 'sent', timing: 'before_input', field: 'mcpServers', destination: 'queryOptions.mcpServers', value: 'registered' },
    { kind: 'sent', timing: 'before_input', field: 'inlineSettings', destination: 'queryOptions.settings', value: 'registered' },
    { kind: 'sent', timing: 'before_input', field: 'autoMemoryDirectory', destination: 'queryOptions.settings.autoMemoryDirectory', value: 'registered' },
    { kind: 'sent', timing: 'before_input', field: 'plansDirectory', destination: 'queryOptions.settings.plansDirectory', value: 'registered' },
    { kind: 'sent', timing: 'before_input', field: 'plugins', destination: 'queryOptions.plugins', value: 'registered' },
    { kind: 'reported', timing: 'before_input', field: 'pluginsApplied', source: 'initialize', value: true },
    { kind: 'dispatch', timing: 'before_input' },
    { kind: 'bind', timing: 'during_run', ids: { requestId } },
    { kind: 'bind', timing: 'during_run', ids: { sessionId } },
    { kind: 'reported', timing: 'during_run', field: 'currentMode', source: 'system/status', value: 'plan' },
    { kind: 'reported', timing: 'during_run', field: 'terminalSubtype', source: 'result', value: 'success' },
    { kind: 'settle', timing: 'during_run', outcome: 'completed' },
    { kind: 'cleanup', timing: 'after_terminal', status: 'confirmed' },
  ],
};

export function assertRevisionTwoClaudeCodeReplay(): void {
  const parsed = parseClaudeCodeControlReceipt(JSON.parse(JSON.stringify(revisionTwo)));
  assert.deepEqual(parsed, revisionTwo);
  assert.equal(parsed.fields.length, 33);
  assert.ok(Object.isFrozen(parsed.fields));
  const { schemaRevision: _revision, ...untagged } = revisionTwo;
  assert.throws(() => parseClaudeCodeControlReceipt(untagged), TypeError);
  let reads = 0;
  const accessor = { ...untagged, get schemaRevision() { reads++; return 2; } };
  assert.throws(() => parseClaudeCodeControlReceipt(accessor), TypeError);
  assert.equal(reads, 0);
  for (const mode of ['default', 'acceptEdits', 'plan', 'dontAsk', 'auto', 'bypassPermissions']) {
    const observations = revisionTwo.observations.map(row => row.field === 'currentMode' ? { ...row, value: mode } : row);
    assert.deepEqual(parseClaudeCodeControlReceipt({ ...revisionTwo, observations }).observations, observations);
  }
  // Inherited mode can be absent at initialization. Explicit mode required an exact startup report.
  const field = 'permissionMode';
  const sentMode = { kind: 'sent', timing: 'before_input', field, destination: 'queryOptions.permissionMode', value: 'plan' };
  const reportMode = { kind: 'reported', timing: 'before_input', field, source: 'initialize', value: 'plan' };
  const explicit = {
    ...revisionTwo, revision: revisionTwo.revision + 1,
    fields: revisionTwo.fields.map(row => row.field === field ? { field, ...startup, selected: 'plan', reason: 'missing' } : row),
    observations: [sentMode, ...revisionTwo.observations],
  };
  assert.throws(() => parseClaudeCodeControlReceipt(explicit), TypeError);
  const confirmed = {
    ...explicit, revision: explicit.revision + 1,
    fields: explicit.fields.map(row => row.field === field ? { ...row, ...matched } : row),
    observations: explicit.observations.flatMap(row => row.kind === 'dispatch' ? [reportMode, row] : [row]),
  };
  assert.deepEqual(parseClaudeCodeControlReceipt(confirmed), confirmed);
  for (const change of [
    { schemaRevision: 3 }, { schemaRevision: 4 }, { fields: revisionTwo.fields.slice(1) },
    { fields: revisionTwo.fields.map(row => row.field === 'plansDirectory' ? { field: 'restricted', ...inherited } : row) },
    { observations: revisionTwo.observations.map(row => row.field === 'currentMode' ? { ...row, value: 'unsupported' } : row) },
    { observations: revisionTwo.observations.map(row => row.field === 'pluginsApplied' ? { ...row, value: false } : row) },
    { runtime: { ...revisionTwo.runtime, route: 'api-key' } },
  ]) assert.throws(() => parseClaudeCodeControlReceipt({ ...revisionTwo, ...change }), TypeError);
}
