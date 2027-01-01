// ------------------------------------------------------------------------------------------------
//                historicalControlReceipt.ts - Offline replay of the first 0.5.5 Cursor receipt
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';

import { parseCursorControlReceipt } from '../../src/index.js';

// Captured from controlPeer with the inert Local executor. Only opaque IDs changed.
// Keep the field list and both independent run reports fixed when the live writer evolves.
const preference = { scope: 'session', earliest: 'unavailable', required: false, outcome: 'unavailable', reason: 'inherited' };
const sent = { kind: 'sent', timing: 'before_input' };
const model = {
  id: 'tern-2', params: [{ id: 'fast', value: 'false' }, { id: 'context', value: 'standard' }], maxMode: false,
};
const report = { kind: 'reported', field: 'model', value: model };
const saved = {
  version: 1, provider: 'cursor_sdk', revision: 14, proposalRevision: 'proposal', launchId: 'launch',
  runtime: { version: '1.7.0', route: 'api_key', platform: 'darwin' },
  ids: { sessionId: 'local-agent', runId: 'primary-run', requestId: 'request' },
  send: 'settled', terminal: 'completed', cleanup: 'confirmed', canceled: false, overflow: false,
  fields: [
    { ...preference, field: 'autoReview' },
    { ...preference, field: 'disallowedTools' },
    { ...preference, field: 'enableAgentRetries', selected: false, reason: 'missing' },
    { ...preference, field: 'mode', scope: 'run' },
    { field: 'model', scope: 'session', earliest: 'before_input', required: true,
      selected: model, outcome: 'matched', reason: 'confirmed' },
    { ...preference, field: 'sandboxEnabled' },
    { ...preference, field: 'settingSources', selected: [], reason: 'missing' },
    { ...preference, field: 'toolInventory', scope: 'run', earliest: 'during_run' },
    { ...preference, field: 'tools' },
  ],
  observations: [
    { ...sent, field: 'model', destination: 'AgentOptions.model', value: model },
    { ...sent, field: 'settingSources', destination: 'AgentOptions.local.settingSources', value: [] },
    { ...sent, field: 'enableAgentRetries', destination: 'AgentOptions.local.enableAgentRetries', value: false },
    { kind: 'bind', timing: 'before_input', ids: { sessionId: 'local-agent' } },
    { ...report, timing: 'before_input', source: 'agent.model' },
    { ...report, timing: 'before_input', source: 'agent.model' },
    { ...sent, field: 'mode', destination: 'agent.send.mode', value: 'agent' },
    { kind: 'dispatch', timing: 'before_input' },
    { kind: 'bind', timing: 'during_run', ids: { runId: 'primary-run', requestId: 'request' } },
    { ...report, timing: 'during_run', source: 'Run.model' },
    { ...report, timing: 'during_run', source: 'RunResult.model' },
    { kind: 'settle', timing: 'during_run', outcome: 'completed' },
    { kind: 'cleanup', timing: 'after_terminal', status: 'confirmed' },
  ],
};

export function assertHistoricalCursorReplay(): void {
  const replayed = parseCursorControlReceipt(JSON.parse(JSON.stringify(saved)));
  assert.deepEqual(replayed, saved);
  assert.ok(Object.isFrozen(replayed.observations));

  for (const mutation of [
    { version: 999 }, { schemaRevision: 1 }, { schemaRevision: 999 }, { revision: 15 }, { raw: 'private' },
    { ids: { ...saved.ids, runId: 'later' } },
    { fields: saved.fields.filter(entry => entry.field !== 'toolInventory') },
    { fields: saved.fields.map(entry => entry.field === 'model' ? { ...entry, selected: { ...model, maxMode: true } } : entry) },
    { observations: saved.observations.map(fact => fact.kind === 'dispatch' ? { ...fact, timing: 'during_run' } : fact) },
    { observations: saved.observations.map(fact => 'source' in fact && fact.source === 'RunResult.model'
      ? { ...fact, source: 'Run.model' } : fact) },
  ]) assert.throws(() => parseCursorControlReceipt({ ...saved, ...mutation }), TypeError);

  // Old fields cannot acquire a new schema revision or an inherited run limit.
  const limit = { ...preference, field: 'maxSteps', scope: 'run' };
  const fields = saved.fields.flatMap(entry => entry.field === 'mode' ? [limit, entry] : [entry]);
  assert.throws(() => parseCursorControlReceipt({ ...saved, fields }), TypeError);
  assert.throws(() => parseCursorControlReceipt({ ...saved, schemaRevision: 2 }), TypeError);
}
