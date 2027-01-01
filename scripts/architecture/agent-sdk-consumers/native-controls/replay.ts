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
verify(claude.parseClaudeCodeControlReceipt, fixtures.claude);
verify(grok.parseGrokBuildControlReceipt, fixtures.grok);
verify(grok.parseGrokBuildControlReceipt, { completed: fixtures.grok.assigned, refused: fixtures.grok.refused });

const assigned = grok.parseGrokBuildControlReceipt(fixtures.grok.assigned);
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
const conflict = cursor.parseCursorControlReceipt(fixtures.cursor.conflict);
assert.equal(conflict.terminal, 'completed');
assert.equal(conflict.cleanup, 'owed');
assert.equal(conflict.invalidation?.code, 'mismatch');
assert.equal(conflict.fields.find(row => row.field === 'model')?.outcome, 'mismatch');
assert.notDeepEqual(conflict.ids, fixtures.cursor.completed.ids);
assert.throws(() => cursor.parseCursorControlReceipt({ ...conflict, ids: fixtures.cursor.completed.ids }), TypeError);
assert.throws(() => cursor.parseCursorControlReceipt({ ...conflict, cleanup: 'confirmed' }), TypeError);
assert.equal(attempts, 0);
process.stdout.write(JSON.stringify({ cases: ['native-controls-replay', 'native-controls-forgery'] }));
