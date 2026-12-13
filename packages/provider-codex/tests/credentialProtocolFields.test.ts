import assert from 'node:assert/strict';
import test from 'node:test';

import { AGENT_CONTENT_STREAM_KINDS, AGENT_EVENT_TYPES, AGENT_ITEM_KINDS, AGENT_ITEM_STATUSES, type AgentEvent } from '@agen-ai/agent-protocol';

import { withPlantingInstance } from './support/displayPlanting.js';
import { AT, piece, scriptedTurn } from './support/displayScriptedTurns.js';
import { DISPLAY_TURN } from './support/displayTurn.js';
import { playTurn, type RequestAnswer } from './support/plantedTurns.js';
import { approval, command } from './support/credentialLateNamed.js';
import { turnCompleted } from './support/subagentTurn.js';

const TOKENS = new Set([
  'tool', 'call', 'command', 'completed', 'in_progress', 'codex_', 'failed', 'model', 'payload',
  'status', 'kind', 'event', 'message', 'running', 'review', 'warning', 'approved', 'accept', 'scoped',
  'exact_action', 'once', 'supported', 'native', 'session', 'request', 'codex', 'scope', 'decline', 'at_least',
  'provider', 'state', 'authority', 'snapshot', 'reported', 'usage_', 'json', 'none', 'value', 'pending', 'cancel', 'expires', 'phase', 'rejected', 'reason',
  ...[...AGENT_ITEM_KINDS, ...AGENT_ITEM_STATUSES, ...AGENT_EVENT_TYPES, ...AGENT_CONTENT_STREAM_KINDS]
    .map((value) => value.split(/[_.]/u).find((part) => part.length >= 3) ?? value),
]);

const decisions: RequestAnswer = (request) => {
  assert.equal(request.requestKind, 'approval');
  const option = request.options.find(({ decision }) => decision === 'approved');
  assert.ok(option);
  return { requestKind: 'approval', requestId: request.requestId, disposition: 'selected', optionId: option.optionId };
};

/** Compare protocol atoms directly. Native evidence remains free to redact the same spellings. */
function atoms(events: readonly AgentEvent[]) {
  return events.flatMap<(string | undefined)[]>((event) => {
    switch (event.type) {
      case 'item.started':
      case 'item.updated':
      case 'item.completed':
        return [[event.type, event.payload.itemKind, event.payload.status, event.payload.itemId]];
      case 'content.delta':
        return [[event.type, event.payload.streamKind, event.payload.itemId]];
      case 'runtime.warning':
      case 'provider.diagnostic':
        return event.payload.code === 'codex_request_display_changed' ? [] : [[event.type, event.payload.code]];
      case 'runtime.error':
      case 'runtime.retrying':
        return [[event.type, event.payload.error.code, event.payload.error.category, event.payload.error.recovery.kind]];
      case 'collaboration.updated':
        return [[event.type, event.payload.node.role, event.payload.node.status, event.payload.node.outcome?.kind, event.payload.node.collaborationId]];
      case 'turn.completed':
        return [[event.type, event.payload.outcome, event.payload.structuredOutput.kind]];
      default:
        return [];
    }
  });
}

test('short credentials leave canonical Codex events, codes and catalog identities intact', async (t) => {
  const source = { ...DISPLAY_TURN, beforeApproval: [
    ...DISPLAY_TURN.beforeApproval, piece('item/started', { item: command('qx', 'date') }),
  ], approval: approval('qy', 'qx', 'Allow this?'), afterApproval: [turnCompleted(AT.threadId, AT.turnId)] };
  // Use a neutral native anchor so the test can plant `turn` without asking for a secret-bearing binding.
  const showcase = JSON.parse(JSON.stringify(source).replaceAll(AT.turnId, 'ZX')) as typeof source;
  const turnsByPrompt = { showcase };
  const { baseline, capabilities } = await withPlantingInstance({ withoutCredentials: true, harnessLogin: true, turnsByPrompt }, async (codex) => ({
    baseline: await playTurn(codex, 'showcase', decisions), capabilities: codex.instance.capabilities,
  }));
  assert.equal(baseline.failure, undefined);
  assert.equal(baseline.events.at(-1)?.type, 'turn.completed');
  const expected = atoms(baseline.events);
  assert.equal(expected.length, 32);
  assert.equal(TOKENS.size, 68);
  for (const value of TOKENS) await t.test(value, async () => {
    await withPlantingInstance({ extraSecretValues: [value], harnessLogin: true, turnsByPrompt }, async (codex) => {
      assert.deepEqual(codex.instance.capabilities, capabilities);
      const result = await playTurn(codex, 'showcase', decisions);
      assert.equal(result.failure, undefined);
      assert.equal(result.events.at(-1)?.type, 'turn.completed');
      // Redaction can remove a whole display-only delta. Every item and its canonical stream kind still agree.
      const withoutDeltas = (entries: ReturnType<typeof atoms>) => entries.filter(([type]) => type !== 'content.delta');
      assert.deepEqual(withoutDeltas(atoms(result.events)), withoutDeltas(expected));
      const expectedStreams = new Set(expected.filter(([type]) => type === 'content.delta').map((row) => JSON.stringify(row)));
      for (const row of atoms(result.events).filter(([type]) => type === 'content.delta')) assert.ok(expectedStreams.has(JSON.stringify(row)));
      const catalog = await codex.instance.configuration!.listConfiguration();
      const model = catalog.fields.find((field) => field.key === 'model');
      assert.ok(model?.fieldKind === 'single_select');
      assert.equal(model.currentValue, 'codex-default');
    });
  });
});

test('native evidence and display still redact a credential that spells a protocol member', async () => {
  const proof = scriptedTurn([
    piece('warning', { message: 'xx tool yy' }),
    piece('model/rerouted', { fromModel: 'ordinary', toModel: 'other', reason: 'xx tool yy' }),
  ]);
  await withPlantingInstance({ extraSecretValues: ['tool'], turnsByPrompt: { proof } }, async (codex) => {
    const run = await playTurn(codex, 'proof');
    assert.equal(run.failure, undefined);
    const warnings = run.events.flatMap((event) => event.type === 'runtime.warning' ? [event.payload] : []);
    assert.equal(warnings[0]?.message, 'xx [REDACTED] yy');
    assert.equal(warnings[1]?.context?.status, 'xx [REDACTED] yy');
    assert.equal(JSON.stringify(run.published).includes('xx tool yy'), false);
    assert.equal(run.events.at(-1)?.type, 'turn.completed');
  });
});
