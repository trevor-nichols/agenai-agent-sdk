// ------------------------------------------------------------------------------------------------
//                teardownGuarantees.test.ts - Native values the protocol cannot carry never stall a turn
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentEvent, AgentRequest } from '@agen-ai/agent-protocol';
import type { ClaudeCodeProviderOptions } from '@agen-ai/provider-claude-code/node';
import type { ClaudeCodeSdkFixture } from '@agen-ai/provider-claude-code/testing';

import { approve, openTestInstance, openTestSession, runTestTurn } from './support/harness.js';
import { editedRecording } from './support/recordings.js';

const KEY = 'sk-ant-api03-FAKE-teardown-key-0000';

/** plan-mode reports two models; the first model key is renamed by `rename`. */
const renamedModel = (rename: (name: string) => string) => editedRecording('plan-mode', (events) => {
  const result = events.find((event) => event.message?.type === 'result')!.message;
  const [name, value] = Object.entries(result.modelUsage)[0]!;
  delete result.modelUsage[name];
  result.modelUsage[rename(name)] = value;
});

const answer = (request: AgentRequest) => request.requestKind !== 'approval' ? undefined
  : approve(request.subject.kind === 'plan' ? request.options[0]!.optionId : 'allow-once')(request);

async function oneTurn(t: Parameters<typeof openTestInstance>[0], fixture: ClaudeCodeSdkFixture, options: Partial<ClaudeCodeProviderOptions> = {}) {
  const { instance, directory } = await openTestInstance(t, [fixture], options);
  const { session } = await openTestSession(instance, directory);
  const turn = await runTestTurn(session as never, 'Go.', answer);
  await session.close({ reason: 'shutdown' });
  return turn.events;
}

const outcome = (events: readonly AgentEvent[]) => (events.at(-1)!.payload as { outcome: string }).outcome;
const usageRows = (events: readonly AgentEvent[]) => events.filter((event) => event.type === 'usage.observed')
  .map((event) => (event.payload as { measurement?: { attribution?: { rows?: { model: { modelId: string } }[] } } }).measurement?.attribution?.rows)
  .find((rows) => rows !== undefined)?.map((row) => row.model.modelId);

test('a model key holding a credential is published verbatim, in code-point order, and the turn completes', { timeout: 20_000 }, async (t) => {
  const events = await oneTurn(t, renamedModel((name) => `${KEY}${name}`), { credentials: { apiKey: KEY } });
  assert.equal(outcome(events), 'completed');
  const rows = usageRows(events)!;
  assert.equal(rows.length, 2);
  assert.ok(rows.some((id) => id.startsWith(KEY)), rows.join());
  assert.deepEqual(rows, [...rows].sort());
});

test('usage Claude reports that the protocol cannot carry is a warning, and the turn keeps Claude\'s outcome', { timeout: 20_000 }, async (t) => {
  const events = await oneTurn(t, renamedModel((name) => ` ${name} `));
  assert.equal(outcome(events), 'completed');
  assert.ok(events.some((event) => event.type === 'runtime.warning' && (event.payload as { code: string }).code === 'claude_code_usage_not_reported'));
});

test('a display policy that throws refuses only the value it was given; the turn still completes', { timeout: 20_000 }, async (t) => {
  const events = await oneTurn(t, editedRecording('plan-mode', () => undefined), {
    displayPolicy: (value, context) => { if (context.field === 'delta') throw new Error('application policy bug'); return value; },
  });
  assert.equal(outcome(events), 'completed');
  assert.equal(events.some((event) => event.type === 'content.delta' && (event.payload as { streamKind: string }).streamKind === 'assistant_text'), false);
  assert.ok(events.some((event) => event.type === 'item.completed' && (event.payload as { itemKind: string }).itemKind === 'file_change'));
});
