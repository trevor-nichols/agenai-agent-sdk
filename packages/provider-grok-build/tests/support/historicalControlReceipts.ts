// ------------------------------------------------------------------------------------------------
//                historicalControlReceipts.ts - Offline Grok Build receipts from the first 0.5.5 candidates
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';

import { parseGrokBuildControlReceipt } from '../../src/index.js';

// Fixed scripted ACP observations. No current field list, preparation helper or receipt writer participates.
const reservationId = '67a7ec82-072d-4451-bb30-af5e03b82e1a';
const nativeId = '703de2ed-097c-441a-93a6-dc7365ac6750';
const requestId = 'agenai-grok-5';
const turnId = 'agenai-turn-task';
const model = 'grok-fixture';
const samplingModel = 'grok-fixture-thinking';
const usage = {
  revision: 'grok-prompt-usage-1', accounting: 'delta', scope: 'turn', descendants: 'unknown', auxiliary: 'unknown',
  kind: 'measured', incomplete: false, counts: { inputTokens: 14, outputTokens: 7, reasoningTokens: 4, cacheRead: 6 },
  models: [{ modelId: 'grok-secondary', inputTokens: 10 }],
};
const inherited = { scope: 'session', earliest: 'before_input', required: false, outcome: 'unavailable', reason: 'inherited' };
const matched = { ...inherited, outcome: 'matched', reason: 'confirmed' };
const sent = { ...inherited, earliest: 'unavailable', reason: 'missing' };
const turn = { ...inherited, scope: 'turn', earliest: 'during_run' };
const info = '_x.ai/session/info';

function historical(mode: 'reserved-only' | 'reserved' | 'assigned' | 'canceled' | 'revision-2' | 'revision-3', permissionMode = 'default') {
  const assigned = mode === 'assigned';
  const canceled = mode === 'canceled';
  const launch = mode === 'revision-3';
  const compact = mode === 'revision-2' || launch;
  const threshold = 'autoCompactThresholdPercent';
  const sessionId = assigned ? nativeId : reservationId;
  const pair = canceled ? { ...inherited, reason: 'missing' } : matched;
  const fields = [
    ...(compact ? [{ field: threshold, ...matched, selected: 65 }] : []),
    ...(launch ? [
      { field: 'denyRules', ...sent, selected: ['Edit'] },
      { field: 'disableMemory', ...sent, selected: true },
      { field: 'disablePlan', ...inherited, earliest: 'unavailable' },
      { field: 'disableSubagents', ...inherited, earliest: 'unavailable' },
      { field: 'disableWebSearch', ...inherited, earliest: 'unavailable' },
      { field: 'disallowedTools', ...inherited, earliest: 'unavailable' },
    ] : []),
    { field: 'effort', ...pair, selected: 'effort-high' },
    { field: 'effortValue', ...sent, selected: 'high' },
    { field: 'model', ...pair, selected: model },
    { field: 'permissionMode', ...(assigned ? { ...inherited, earliest: 'unavailable' } : { ...sent, selected: permissionMode }) },
    { field: 'promptResult', ...turn },
    { field: 'promptUsage', ...turn },
    { field: 'reservationId', ...(assigned ? inherited : { ...matched, selected: reservationId }) },
    { field: 'resolvedModelId', ...inherited },
    { field: 'samplingModel', ...pair, selected: samplingModel },
  ];
  // Both the original nine-field reservation and the later ten-field inventory used envelope version 1.
  if (mode === 'reserved' || assigned || compact) {
    fields.push({ field: 'sessionIdentity', ...(assigned ? { ...matched, required: true, selected: 'provider-assigned' } : inherited) });
  }
  const common = {
    ...(compact && { schemaRevision: launch ? 3 : 2 }),
    version: 1, provider: 'grok_build', runtime: { version: 'fixture', route: 'api-key' },
    proposalRevision: 'revision', launchId: 'launch', cleanup: 'confirmed', canceled: false, overflow: false, fields,
  };
  const writes = [
    ...(assigned ? [] : [
      { kind: 'sent', timing: 'before_input', field: 'permissionMode', destination: 'launch.permissionMode', value: permissionMode },
      ...(launch ? [
        { kind: 'sent', timing: 'before_input', field: 'disableMemory', destination: 'launch.disableMemory', value: true },
        { kind: 'sent', timing: 'before_input', field: 'denyRules', destination: 'launch.denyRules', value: ['Edit'] },
      ] : []),
      ...(compact ? [{ kind: 'sent', timing: 'before_input', field: threshold, destination: 'session.auto_compact_threshold_percent', value: 65 }] : []),
      { kind: 'sent', timing: 'before_input', field: 'reservationId', destination: 'session/new._meta.sessionId', value: reservationId },
    ]),
    { kind: 'sent', timing: 'before_input', field: 'model', destination: 'session/new._meta.modelId', value: model },
    { kind: 'sent', timing: 'before_input', field: 'effortValue', destination: 'session/new._meta.reasoningEffort', value: 'high' },
  ];
  if (canceled) {
    const refusal = { code: 'canceled', phase: 'open', action: 'stop' };
    return {
      ...common, revision: 10, send: 'refused', refusal, ids: { sessionId },
      observations: [
        ...writes,
        { kind: 'cleanup', timing: 'before_input', status: 'owed' },
        { kind: 'bind', timing: 'cleanup', ids: { sessionId } },
        { kind: 'reported', timing: 'cleanup', field: 'reservationId', source: info, value: reservationId },
        { kind: 'refuse', timing: 'cleanup', reason: refusal },
        { kind: 'cleanup', timing: 'cleanup', status: 'confirmed' },
      ],
    };
  }
  const sample = [
    { kind: 'reported', timing: 'before_input', field: 'samplingModel', source: info, value: samplingModel },
    ...(compact ? [{ kind: 'reported', timing: 'before_input', field: threshold, source: info, value: 65 }] : []),
  ];
  const dispatched = {
    ...common, revision: assigned ? 13 : launch ? 20 : compact ? 18 : 15,
    send: 'dispatched', cleanup: 'pending', ids: { sessionId, requestId, turnId },
    observations: [
      ...writes,
      { kind: 'bind', timing: 'before_input', ids: { sessionId } },
      assigned
        ? { kind: 'reported', timing: 'before_input', field: 'sessionIdentity', source: '_x.ai/sessions/list', value: 'provider-assigned' }
        : { kind: 'reported', timing: 'before_input', field: 'reservationId', source: info, value: reservationId },
      { kind: 'reported', timing: 'before_input', field: 'model', source: 'configOptions', value: model },
      { kind: 'reported', timing: 'before_input', field: 'effort', source: 'configOptions', value: 'effort-high' },
      ...sample,
      { kind: 'reported', timing: 'before_input', field: 'resolvedModelId', source: info, value: model },
      ...sample,
      { kind: 'dispatch', timing: 'before_input' },
      { kind: 'bind', timing: 'during_run', ids: { requestId } },
      { kind: 'bind', timing: 'during_run', ids: { turnId } },
    ],
  };
  if (mode === 'reserved-only') return dispatched;
  return {
    ...common, revision: dispatched.revision + 4, send: 'settled', terminal: 'completed', ids: dispatched.ids,
    observations: [
      ...dispatched.observations,
      { kind: 'reported', timing: 'during_run', field: 'promptResult', source: 'session/prompt', value: 'end_turn' },
      { kind: 'reported', timing: 'during_run', field: 'promptUsage', source: 'session/prompt._meta.usage', value: usage },
      { kind: 'settle', timing: 'during_run', outcome: 'completed' },
      { kind: 'cleanup', timing: 'after_terminal', status: 'confirmed' },
    ],
  };
}

export function assertHistoricalGrokBuildReplay(mode: Parameters<typeof historical>[0]): void {
  const receipt = historical(mode);
  const parsed = parseGrokBuildControlReceipt(JSON.parse(JSON.stringify(receipt)));
  assert.deepEqual(parsed, receipt);
  assert.ok(Object.isFrozen(parsed.observations));
  if (mode !== 'assigned') {
    for (const value of ['auto', 'bypassPermissions']) assert.deepEqual(parseGrokBuildControlReceipt(historical(mode, value)), historical(mode, value));
    for (const value of ['acceptEdits', 'dontAsk', 'plan']) {
      const wire = historical(mode, value);
      if (mode === 'revision-3') assert.deepEqual(parseGrokBuildControlReceipt(wire), wire);
      else assert.throws(() => parseGrokBuildControlReceipt(wire), TypeError);
    }
  }
  const extra = mode === 'revision-3' ? { field: 'noAutoUpdate', ...inherited, earliest: 'unavailable' }
    : mode === 'revision-2' ? { field: 'disableMemory', ...inherited, earliest: 'unavailable' }
    : { field: 'autoCompactThresholdPercent', ...inherited };
  const { schemaRevision, ...untagged } = receipt;
  if (schemaRevision !== undefined) assert.throws(() => parseGrokBuildControlReceipt(untagged), TypeError);
  for (const change of [
    { version: 999 }, ...[1, 2, 3, 4, 999].filter(value => value !== schemaRevision).map(value => ({ schemaRevision: value })),
    { revision: 999 }, { raw: 'private' },
    { ids: { ...receipt.ids, sessionId: mode === 'assigned' ? reservationId : nativeId } },
    { fields: receipt.fields.filter(row => row.field !== 'promptUsage') },
    { fields: [extra, ...receipt.fields] },
    { fields: [extra, ...receipt.fields.slice(1)] },
    { fields: historical(mode === 'assigned' ? 'reserved' : 'assigned').fields },
  ]) assert.throws(() => parseGrokBuildControlReceipt({ ...receipt, ...change }), TypeError);
}
