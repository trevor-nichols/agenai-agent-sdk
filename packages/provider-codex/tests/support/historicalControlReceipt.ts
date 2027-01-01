// ------------------------------------------------------------------------------------------------
//                historicalControlReceipt.ts - Offline replay of the first 0.5.5 Codex receipt
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';

import { parseCodexControlReceipt } from '../../src/index.js';

// Captured from controlledPeer with the default pair, required model and image generation off.
// Keep these facts independent of the current writer and menu. Only the opaque proposal and launch IDs changed.
const inherited = { required: false, outcome: 'unavailable', reason: 'inherited' };
const opening = { ...inherited, scope: 'session', earliest: 'before_input' };
const preference = { ...inherited, scope: 'session', earliest: 'unavailable' };
const sent = { kind: 'sent', timing: 'before_input' };
const opened = { kind: 'reported', timing: 'before_input', source: 'thread/start' };
const updated = { kind: 'reported', timing: 'during_run', source: 'thread/settings/updated' };
const access = { kind: 'sandbox', mode: 'read-only' };
const tier = { kind: 'listed', id: 'priority' };
const model = 'gpt-5.6-luna';
const saved = {
  version: 1, provider: 'codex', revision: 22, proposalRevision: 'proposal', launchId: 'launch',
  runtime: { version: '1.234.5', route: 'chatgpt', platform: 'darwin' },
  ids: { sessionId: 'thread-scripted-1', requestId: 'agenai-codex-44', turnId: 'native-1' },
  send: 'settled', terminal: 'completed', cleanup: 'confirmed', canceled: false, overflow: false,
  fields: [
    { ...opening, field: 'access' },
    { ...opening, field: 'approvalPolicy' },
    { ...opening, field: 'approvalsReviewer' },
    { ...inherited, field: 'collaboration', scope: 'turn', earliest: 'during_run' },
    { ...preference, field: 'imageGeneration', selected: false, reason: 'missing' },
    { ...opening, field: 'model', required: true, selected: model, outcome: 'matched', reason: 'confirmed' },
    { ...opening, field: 'openingReasoningEffort' },
    { field: 'reasoningEffort', scope: 'turn', earliest: 'during_run', required: false,
      selected: 'low', outcome: 'matched', reason: 'confirmed' },
    { ...preference, field: 'requestUserInput' },
    { ...opening, field: 'serviceTier' },
    { ...preference, field: 'shellTool' },
    { ...preference, field: 'summary', scope: 'turn' },
    { ...preference, field: 'updatePlan' },
    { ...preference, field: 'verbosity' },
    { ...preference, field: 'viewImage' },
    { ...preference, field: 'webSearch' },
  ],
  observations: [
    { ...sent, field: 'model', destination: 'thread/start.model', value: model },
    { ...sent, field: 'imageGeneration', destination: 'thread/start.config.features.image_generation', value: false },
    { kind: 'bind', timing: 'before_input', ids: { sessionId: 'thread-scripted-1' } },
    { ...opened, field: 'model', value: model },
    { ...opened, field: 'openingReasoningEffort', value: 'medium' },
    { ...opened, field: 'approvalPolicy', value: 'on-request' },
    { ...opened, field: 'approvalsReviewer', value: 'user' },
    { ...opened, field: 'access', value: access },
    { ...opened, field: 'serviceTier', value: tier },
    { ...sent, field: 'model', destination: 'turn/start.model', value: model },
    { ...sent, field: 'reasoningEffort', destination: 'turn/start.effort', value: 'low' },
    { kind: 'dispatch', timing: 'before_input' },
    { kind: 'bind', timing: 'during_run', ids: { requestId: 'agenai-codex-44', turnId: 'native-1' } },
    { ...updated, field: 'model', value: model },
    { ...updated, field: 'reasoningEffort', value: 'low' },
    { ...updated, field: 'approvalPolicy', value: 'on-request' },
    { ...updated, field: 'approvalsReviewer', value: 'user' },
    { ...updated, field: 'access', value: access },
    { ...updated, field: 'serviceTier', value: tier },
    { kind: 'settle', timing: 'during_run', outcome: 'completed' },
    { kind: 'cleanup', timing: 'after_terminal', status: 'confirmed' },
  ],
};

export function assertHistoricalCodexReplay(): void {
  const replayed = parseCodexControlReceipt(JSON.parse(JSON.stringify(saved)));
  assert.deepEqual(replayed, saved);
  assert.ok(Object.isFrozen(replayed.observations));

  for (const mutation of [
    { version: 999 }, { schemaRevision: 1 }, { schemaRevision: 999 }, { revision: 23 }, { raw: 'private' },
    { ids: { ...saved.ids, turnId: 'later' } },
    { fields: saved.fields.filter(entry => entry.field !== 'summary') },
    { fields: saved.fields.map(entry => entry.field === 'summary' ? { ...entry, earliest: 'during_run' } : entry) },
    { observations: saved.observations.map(fact => fact.kind === 'dispatch' ? { ...fact, timing: 'during_run' } : fact) },
  ]) assert.throws(() => parseCodexControlReceipt({ ...saved, ...mutation }), TypeError);

  // The first schema excluded summary even if the selection and write agree.
  const fields = saved.fields.map(entry => entry.field === 'summary' ? { ...entry, selected: 'concise', reason: 'missing' } : entry);
  const summary = { ...sent, field: 'summary', destination: 'turn/start.summary', value: 'concise' };
  const observations = saved.observations.flatMap(fact => fact.kind === 'dispatch' ? [summary, fact] : [fact]);
  assert.throws(() => parseCodexControlReceipt({ ...saved, revision: 23, fields, observations }), TypeError);
}
