// ------------------------------------------------------------------------------------------------
//                replay.ts - Read retained receipts without provider sessions or vendor SDKs
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';

import type { ControlReceipt } from '@agen-ai/provider-kit';
import type { Fixtures } from './proof.js';

// Install guards before the first runtime package import. Count attempts even if a dependency
// were to catch our error and fall back to a different entrypoint.
for (const key of Object.keys(process.env)) delete process.env[key];
let attempts = 0;
function blocked(): never {
  attempts++;
  throw new Error('Offline replay cannot use a vendor SDK, a harness or the network.');
}
globalThis.fetch = blocked;
Object.defineProperty(globalThis, 'WebSocket', { value: blocked });
const vendor = /(?:^|\/)(?:@cursor|@anthropic-ai|@openai|@xai)\//u;
const liveEntry = /@agen-ai\/provider-[^/]+\/(?:node|testing)(?:\/|$)/u;
const io = /^(?:node:)?(?:net|tls|dgram|dns|http|https|http2|child_process|worker_threads)(?:\/|$)/u;
registerHooks({
  resolve(specifier, context, next) {
    if (io.test(specifier) || vendor.test(specifier) || liveEntry.test(specifier)) blocked();
    const result = next(specifier, context);
    if (vendor.test(result.url) || io.test(result.url)) blocked();
    return result;
  },
});

const codex = await import('@agen-ai/provider-codex');
const cursor = await import('@agen-ai/provider-cursor');
const claude = await import('@agen-ai/provider-claude-code');
const grok = await import('@agen-ai/provider-grok-build');

// This journal belongs to the proof. Applications authenticate their own journal and bind the
// approved proposal and native IDs independently. Receipt parsers establish internal consistency.
const fixtures: Fixtures = JSON.parse(readFileSync(new URL('./receipts.json', import.meta.url), 'utf8'));
const { cursorV1, codexV1 } = fixtures;
assert.equal(codexV1.source, 'codex.turn_selection.v1');
assert.equal(cursorV1.source, 'cursor.run_selection.v1');
const checked = codex.parseCodexTurnSelection(codexV1);
assert.equal(checked.kind, 'reported');
assert.equal(checked.admission, 'checked_before_send');
assert.equal(checked.turnId, 'native-turn');
assert.deepEqual(checked.requested, { model: 'gpt-5.6-luna', reasoningEffort: 'low' });
assert.deepEqual(checked.observed, { ...checked.requested, modelProvider: 'openai' });
const selection = cursor.parseCursorRunSelection(cursorV1);
assert.equal(selection.kind, 'reported');
assert.equal(selection.runId, 'run-match');
assert.equal(selection.source, 'handle_and_result');
assert.throws(() => codex.parseCodexTurnSelection({ ...codexV1, source: cursorV1.source }), TypeError);
assert.throws(() => cursor.parseCursorRunSelection({ ...cursorV1, dataBytes: 0 }), TypeError);

function verify(
  parse: (input: unknown) => ControlReceipt,
  pair: { completed: ControlReceipt; refused: ControlReceipt },
) {
  const completed = parse(pair.completed);
  const refused = parse(pair.refused);
  assert.deepEqual(completed, pair.completed);
  assert.deepEqual(refused, pair.refused);
  assert.equal(completed.send, 'settled');
  assert.equal(completed.terminal, 'completed');
  assert.equal(completed.cleanup, 'confirmed');
  assert.equal(completed.invalidation, undefined);
  assert.equal(refused.send, 'refused');
  assert.equal(refused.terminal, undefined);
  assert.ok(refused.refusal);
  assert.ok(!refused.observations.some(row => row.kind === 'dispatch'));
  assert.ok(completed.ids.sessionId);
  assert.ok(completed.fields.some(row => row.required));
  for (const field of completed.fields.filter(row => row.required)) assert.equal(field.outcome, 'matched');

  const observations = [...completed.observations];
  const dispatch = observations.findIndex(row => row.kind === 'dispatch');
  const settle = observations.findIndex(row => row.kind === 'settle');
  assert.ok(dispatch >= 0 && settle > dispatch);
  // Preserve all fields and the revision count while placing settlement before dispatch.
  [observations[dispatch], observations[settle]] = [observations[settle]!, observations[dispatch]!];
  for (const edit of [
    { observations },
    { ids: { ...completed.ids, sessionId: 'different-session' } },
    { version: 2 }, { revision: completed.revision + 1 }, { extra: 'unknown' },
    { runtime: { ...completed.runtime, apiKey: 'private' } },
    { runtime: { ...completed.runtime, version: '/private/fixture' } },
    { cleanup: 'owed' }, { terminal: 'failed' },
  ]) assert.throws(() => parse({ ...completed, ...edit }), TypeError);
}

verify(codex.parseCodexControlReceipt, fixtures.codex);
verify(cursor.parseCursorControlReceipt, fixtures.cursor);
verify(cursor.parseCursorControlReceipt, { completed: fixtures.cursor.structured, refused: fixtures.cursor.refused });
verify(claude.parseClaudeCodeControlReceipt, fixtures.claude);
verify(claude.parseClaudeCodeControlReceipt, { completed: fixtures.claude.signedIn, refused: fixtures.claude.refused });
verify(grok.parseGrokBuildControlReceipt, fixtures.grok);
verify(grok.parseGrokBuildControlReceipt, { completed: fixtures.grok.assigned, refused: fixtures.grok.refused });
verify(grok.parseGrokBuildControlReceipt, { completed: fixtures.grok.signedIn, refused: fixtures.grok.refused });

const signedIn = claude.parseClaudeCodeControlReceipt(fixtures.claude.signedIn);
assert.equal(signedIn.runtime?.route, 'harness-login');
assert.deepEqual(signedIn.fields.find(row => row.field === 'settingSources')?.selected, ['user', 'project', 'local']);
assert.equal(signedIn.fields.find(row => row.field === 'strictMcpConfig')?.selected, true);
const registered = {
  mcpServers: 'queryOptions.mcpServers',
  inlineSettings: 'queryOptions.settings',
  autoMemoryDirectory: 'queryOptions.settings.autoMemoryDirectory',
  plansDirectory: 'queryOptions.settings.plansDirectory',
  plugins: 'queryOptions.plugins',
};
for (const [field, destination] of Object.entries(registered)) {
  const row = signedIn.fields.find(item => item.field === field);
  assert.equal(row?.selected, 'registered');
  assert.equal(row?.outcome, 'unavailable');
  assert.deepEqual(signedIn.observations.filter(event => event.kind === 'sent' && event.field === field),
    [{ kind: 'sent', timing: 'before_input', field, destination, value: 'registered' }]);
}
assert.equal(signedIn.schemaRevision, 4);
assert.equal(signedIn.fields.find(row => row.field === 'mcpServersDelivery')?.selected, 'initialize');
assert.equal(signedIn.fields.find(row => row.field === 'settingsDelivery')?.selected, 'argv');
assert.equal(signedIn.observations.some(row => row.kind === 'reported' && row.field === 'settingsApplied'), false);
// The argv markers precede the verified plugin and server write. Each needs its own acknowledgment.
const pluginWrite = signedIn.observations.findIndex(event => event.kind === 'sent' && event.field === 'plugins');
const serverWrite = signedIn.observations.findIndex(event => event.kind === 'sent' && event.field === 'mcpServers');
const settingsWrite = signedIn.observations.findIndex(event => event.kind === 'sent' && event.field === 'inlineSettings');
assert.ok(pluginWrite > settingsWrite && serverWrite > settingsWrite);
assert.ok(signedIn.observations.findIndex(event => event.kind === 'reported' && event.field === 'mcpServersApplied'
  && event.source === 'initialize' && event.value === true) > serverWrite);
const negative = signedIn.observations.map(event => event.kind === 'reported' && event.field === 'mcpServersApplied'
  ? { ...event, value: false } : event);
assert.throws(() => claude.parseClaudeCodeControlReceipt({ ...signedIn, observations: negative }), TypeError);
assert.ok(signedIn.observations.findIndex(event => event.kind === 'reported' && event.field === 'pluginsApplied'
  && event.source === 'initialize' && event.value === true) > pluginWrite);
assert.throws(() => claude.parseClaudeCodeControlReceipt({
  ...signedIn, runtime: { ...signedIn.runtime, route: 'api-key' },
}), TypeError);
assert.equal(fixtures.claude.completed.runtime?.route, 'api-key');
assert.deepEqual(fixtures.claude.completed.fields.find(row => row.field === 'settingSources')?.selected, []);
assert.equal(fixtures.claude.completed.fields.find(row => row.field === 'mcpServers')?.selected, 'empty');

const assigned = grok.parseGrokBuildControlReceipt(fixtures.grok.assigned);
for (const [receipt, route] of [[assigned, 'api-key'], [fixtures.grok.signedIn, 'harness-login']] as const) {
  assert.equal(receipt.schemaRevision, 6);
  for (const [key, expected] of [['tools', ['read_file', 'grep']], ['sandboxProfile', 'workspace']] as const) {
    const delivered = receipt.fields.find(row => row.field === key);
    assert.deepEqual(delivered?.selected, expected);
    assert.equal(delivered?.outcome, 'unavailable');
    const forged = receipt.fields.map(row => row.field === key ? { ...row, outcome: 'matched', reason: 'confirmed' } : row);
    assert.throws(() => grok.parseGrokBuildControlReceipt({ ...receipt, fields: forged }), TypeError);
  }
  assert.equal(receipt.runtime?.route, route);
  assert.equal(receipt.fields.find(field => field.field === 'noAutoUpdate')?.selected, true);
  assert.deepEqual(receipt.observations.find(event => event.kind === 'sent'), {
    kind: 'sent', timing: 'before_input', field: 'noAutoUpdate', destination: 'launch.noAutoUpdate', value: true,
  });
  const field = 'webSettings';
  const profile = receipt.fields.find(row => row.field === field);
  assert.equal(profile?.selected, 'registered');
  assert.equal(profile?.outcome, 'unavailable');
  assert.doesNotMatch(JSON.stringify(receipt), /example\.invalid|searchAllowedDomains|webFetch|allowed_domains/u);
  const observations = [...receipt.observations];
  const index = observations.findIndex(event => event.kind === 'sent' && event.field === field);
  assert.ok(index > 0);
  const previous = observations[index - 1]!;
  assert.ok(previous.kind === 'sent' && previous.field === 'autoCompactThresholdPercent');
  assert.deepEqual(observations[index], {
    kind: 'sent', timing: 'before_input', field, destination: 'profile.webSettings', value: 'registered',
  });
  // The marker discloses neither a domain list nor proof of enforcement.
  const privatePolicy = { webFetch: false, searchAllowedDomains: ['example.invalid'] };
  assert.throws(() => grok.parseGrokBuildControlReceipt({
    ...receipt,
    fields: receipt.fields.map(row => row.field === field ? { ...row, selected: privatePolicy } : row),
    observations: observations.map((event, i) => i === index ? { ...event, value: privatePolicy } : event),
  }), TypeError);
  assert.throws(() => grok.parseGrokBuildControlReceipt({
    ...receipt, fields: receipt.fields.map(row => row.field === field ? { ...row, outcome: 'matched', reason: 'confirmed' } : row),
  }), TypeError);
  [observations[index - 1], observations[index]] = [observations[index]!, previous];
  assert.throws(() => grok.parseGrokBuildControlReceipt({ ...receipt, observations }), TypeError);
  for (const schemaRevision of [3, 4, 5]) {
    assert.throws(() => grok.parseGrokBuildControlReceipt({ ...receipt, schemaRevision }), TypeError);
  }
}
for (const receipt of [fixtures.grok.completed, fixtures.grok.refused]) {
  assert.equal(receipt.fields.find(field => field.field === 'noAutoUpdate')?.selected, undefined);
  assert.ok(!receipt.observations.some(event => event.kind === 'sent' && event.field === 'noAutoUpdate'));
  assert.equal(receipt.fields.find(row => row.field === 'webSettings')?.selected, undefined);
  assert.ok(!receipt.observations.some(event => 'field' in event && event.field === 'webSettings'));
  // The previous inventory never contained either profile registration.
  const historical = { ...receipt, schemaRevision: 4,
    fields: receipt.fields.filter(row => row.field !== 'webSettings' && row.field !== 'instructionFiles'
    && row.field !== 'sandboxProfile' && row.field !== 'nativeSources' && row.field !== 'tools') };
  assert.deepEqual(grok.parseGrokBuildControlReceipt(historical), historical);
}
assert.notEqual(assigned.ids.sessionId, fixtures.grok.completed.ids.sessionId);
assert.equal(assigned.fields.find(row => row.field === 'sessionIdentity')?.selected, 'provider-assigned');
assert.ok(!assigned.observations.some(row => row.kind === 'sent' && row.field === 'reservationId'));
assert.throws(() => grok.parseGrokBuildControlReceipt({
  ...assigned, ids: { ...assigned.ids, sessionId: fixtures.grok.completed.ids.sessionId },
}), TypeError);

const fresh = codex.parseCodexControlReceipt(fixtures.codex.fresh);
assert.equal(fresh.terminal, 'completed');
assert.equal(fresh.cleanup, 'confirmed');
assert.deepEqual(fresh.fields.find(row => row.field === 'access')?.selected, { kind: 'sandbox', mode: 'workspace-write' });

verify(codex.parseCodexControlReceipt, { completed: fixtures.codex.preferences, refused: fixtures.codex.refused });
const preferences = codex.parseCodexControlReceipt(fixtures.codex.preferences);
assert.equal(preferences.schemaRevision, 3);
assert.equal(codex.parseCodexControlReceipt({ ...preferences, schemaRevision: 2 }).schemaRevision, 2);
verify(codex.parseCodexControlReceipt, { completed: fixtures.codex.alias, refused: fixtures.codex.refused });
const alias = codex.parseCodexControlReceipt(fixtures.codex.alias);
assert.deepEqual(alias.fields.find(row => row.field === 'access')?.selected,
  { kind: 'profile', id: 'review', extends: ':read-only' });
assert.throws(() => codex.parseCodexControlReceipt({ ...alias, schemaRevision: 2 }), TypeError);
assert.equal(preferences.runtime?.route, 'chatgpt');
for (const [field, destination, value, source] of [
  ['summary', 'turn/start.summary', 'concise', 'thread/settings/updated'],
  ['verbosity', 'thread/start.config.model_verbosity', 'medium'],
  ['webSearch', 'thread/start.config.web_search', 'cached'],
  ['shellTool', 'thread/start.config.features.shell_tool', true, 'experimentalFeature/list'],
  ['viewImage', 'thread/start.config.features.view_image', false, 'experimentalFeature/list'],
  ['imageGeneration', 'thread/start.config.features.image_generation', true, 'experimentalFeature/list'],
  ['updatePlan', 'thread/start.config.tools.update_plan.enabled', true],
  ['requestUserInput', 'thread/start.config.tools.experimental_request_user_input.enabled', true],
] as const) {
  const row = preferences.fields.find(entry => entry.field === field);
  assert.equal(row?.selected, value);
  assert.equal(row?.required, source === 'experimentalFeature/list');
  assert.equal(row?.outcome, source ? 'matched' : 'unavailable');
  assert.equal(fresh.fields.find(entry => entry.field === field)?.selected, undefined);
  const timing = field === 'summary' ? 'during_run' : 'before_input';
  const facts = preferences.observations.filter(event => 'field' in event && event.field === field);
  assert.deepEqual(facts, [
    { kind: 'sent', timing: 'before_input', field, destination, value },
    ...(source ? [{ kind: 'reported', timing, field, source, value }] : []),
  ]);
  const observations = preferences.observations.map(event => event.kind === 'sent' && event.field === field
    ? { ...event, destination: field === 'summary' ? 'thread/start.config.model_reasoning_summary' : 'turn/start.summary' }
    : event);
  assert.throws(() => codex.parseCodexControlReceipt({ ...preferences, observations }), TypeError);
}
for (const field of ['summary', 'viewImage']) {
  const observations = preferences.observations.map(event => event.kind === 'reported' && event.field === field
    ? { ...event, kind: 'used' } : event);
  assert.throws(() => codex.parseCodexControlReceipt({ ...preferences, observations }), TypeError);
}
const { schemaRevision: _codexRevision, ...previousCodex } = preferences;
assert.throws(() => codex.parseCodexControlReceipt(previousCodex), TypeError);
assert.throws(() => codex.parseCodexControlReceipt({
  ...preferences, runtime: { ...preferences.runtime, route: 'api_key' },
}), TypeError);

const conflict = cursor.parseCursorControlReceipt(fixtures.cursor.conflict);
assert.equal(conflict.terminal, 'completed');
assert.equal(conflict.cleanup, 'owed');
assert.equal(conflict.invalidation?.code, 'mismatch');
assert.equal(conflict.fields.find(row => row.field === 'model')?.outcome, 'mismatch');
assert.notDeepEqual(conflict.ids, fixtures.cursor.completed.ids);
assert.throws(() => cursor.parseCursorControlReceipt({ ...conflict, ids: fixtures.cursor.completed.ids }), TypeError);
assert.throws(() => cursor.parseCursorControlReceipt({ ...conflict, cleanup: 'confirmed' }), TypeError);

const structured = cursor.parseCursorControlReceipt(fixtures.cursor.structured);
assert.equal(structured.schemaRevision, 2);
assert.equal(structured.runtime?.route, 'api_key');
assert.notDeepEqual(structured.ids, fixtures.cursor.completed.ids);
for (const [field, destination, value, invalid] of [
  ['toolApproval', 'AgentOptions.local.onToolApproval', 'host', 'approved'],
  ['mcpElicitation', 'AgentOptions.local.onMcpElicitation', 'host', { action: 'accept' }],
  ['maxSteps', 'agent.send.limits.maxSteps', 8, 2 ** 32],
  ['maxOutputTokens', 'agent.send.limits.maxOutputTokens', 4096, 0],
  ['structuredOutput', 'agent.send.outputSchema', true, { type: 'object' }],
  ['abortOnCancel', 'agent.send.signal', true, false],
] as const) {
  const row = structured.fields.find(entry => entry.field === field);
  assert.equal(row?.selected, value);
  assert.equal(row?.outcome, 'unavailable');
  assert.deepEqual(structured.observations.filter(event => event.kind === 'sent' && event.field === field),
    [{ kind: 'sent', timing: 'before_input', field, destination, value }]);
  assert.equal(fixtures.cursor.completed.fields.find(entry => entry.field === field)?.selected, undefined);
  assert.ok(!fixtures.cursor.completed.observations.some(event => event.kind === 'sent' && event.field === field));
  // Alter both records consistently so a simple selected/sent comparison cannot catch the forgery.
  const fields = structured.fields.map(entry => entry.field === field ? { ...entry, selected: invalid } : entry);
  const observations = structured.observations.map(event => event.kind === 'sent' && event.field === field
    ? { ...event, value: invalid } : event);
  assert.throws(() => cursor.parseCursorControlReceipt({ ...structured, fields, observations }), TypeError);
}
const writes = [...structured.observations];
const step = writes.findIndex(event => event.kind === 'sent' && event.field === 'maxSteps');
const tokens = writes.findIndex(event => event.kind === 'sent' && event.field === 'maxOutputTokens');
[writes[step], writes[tokens]] = [writes[tokens]!, writes[step]!];
assert.throws(() => cursor.parseCursorControlReceipt({ ...structured, observations: writes }), TypeError);
const { schemaRevision: _revision, ...untagged } = structured;
assert.throws(() => cursor.parseCursorControlReceipt(untagged), TypeError);
assert.equal(attempts, 0);
process.stdout.write(JSON.stringify({ cases: ['native-controls-replay', 'native-controls-forgery'] }));
