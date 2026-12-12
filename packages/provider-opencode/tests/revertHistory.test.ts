// ------------------------------------------------------------------------------------------------
//                revertHistory.test.ts - A staged revert as OpenCode 2.2.5 keeps it: the next prompt deletes the turns (D29)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentOperationId, parseAgentOperationInvocationId, parseAgentTurnId } from '@agen-ai/agent-protocol';
import type { AgentProviderSession } from '@agen-ai/agent-runtime';

import { collectOpenCodeTurn, createOpenCodeHarness, type OpenCodeHarness, OPENCODE_TEST_SESSION, openCodeResumableSession,
  openCodeSyntheticTurn, openCodeTurn } from './support/harness.js';

const MESSAGES = [{ id: 'msg_turn_one', type: 'user' }, { id: 'msg_answer_one', type: 'assistant' },
  { id: 'msg_turn_two', type: 'user' }, { id: 'msg_answer_two', type: 'assistant' }];
const TURNS = ['msg_turn_one', 'msg_turn_two', 'msg_turn_three'].flatMap((inbox) => openCodeSyntheticTurn([], inbox));

async function operate(session: AgentProviderSession, operationId: string) {
  if (session.operations.kind !== 'supported') throw new Error('OpenCode offers its revert');
  const result = await session.operations.invokeOperation({ observationTurnId: parseAgentTurnId(`operation-${operationId}-${Math.random()}`),
    invocation: { invocationId: parseAgentOperationInvocationId(`invoke-${operationId}-${Math.random()}`), operationId: parseAgentOperationId(operationId),
      expectedRevision: 1, values: [] } });
  return result.status === 'failed' ? `failed ${result.error?.code}` : `${result.status} ${result.outputText ?? ''}`.trim();
}

const revertWrites = (harness: OpenCodeHarness) => harness.requests()
  .filter((entry) => entry.kind === 'request' && entry.method !== 'GET' && /\/revert(?:\/commit)?$/u.test(String(entry.path))).length;

test('a staged revert says the next prompt deletes its turns, and once a prompt has, nothing is left to undo or keep', async () => {
  const harness = await createOpenCodeHarness({ events: [TURNS], sessions: openCodeResumableSession(), messages: { [OPENCODE_TEST_SESSION]: MESSAGES } });
  try {
    const session = await harness.createSession();
    for (const turn of ['1', '2']) await collectOpenCodeTurn(session, openCodeTurn('Work', turn));
    const staged = await operate(session, 'revert-last-turn');
    assert.match(staged, /^completed .*Undo the revert to keep those turns\. Keeping it, or sending the next prompt, deletes them for good\.$/u);
    await collectOpenCodeTurn(session, openCodeTurn('Work again', '3'));
    // OpenCode committed the revert with that prompt: its cancel and its commit would answer 204 and change nothing.
    assert.deepEqual([await operate(session, 'undo-revert'), await operate(session, 'keep-revert')],
      ['failed opencode_revert_nothing_staged', 'failed opencode_revert_nothing_staged']);
    assert.equal(revertWrites(harness), 0, 'no cancel or commit is sent for a revert OpenCode no longer holds');
    assert.match(await operate(session, 'revert-last-turn'), /^completed /u, 'the next revert stages the first turn, the only one OpenCode kept');
    const staging = harness.requests().filter((entry) => entry.kind === 'request' && String(entry.path).endsWith('/revert/stage'));
    assert.deepEqual(staging.map((entry) => entry.body?.messageID), ['msg_turn_two', 'msg_turn_one']);
  } finally {
    await harness.dispose();
  }
});

/** Another client's call to OpenCode, made just before the provider's own `write`, after the provider read the stage. */
function racing(write: Readonly<{ method: string; path: string }>, other: Readonly<{ method: string; path: string }>): typeof fetch {
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (init?.method === write.method && url.pathname.endsWith(`/${write.path}`)) {
      const peer = new URL(url.pathname.replace(/\/revert(?:\/commit)?$/u, `/${other.path}`), url.origin);
      assert.equal((await fetch(peer, { method: other.method, headers: init.headers })).status, 204);
    }
    return fetch(input, init);
  };
}

for (const [operationId, write, other, expected] of [
  ['keep-revert', { method: 'POST', path: 'revert/commit' }, { method: 'DELETE', path: 'revert' }, 'failed opencode_revert_cancelled_elsewhere'],
  ['undo-revert', { method: 'DELETE', path: 'revert' }, { method: 'POST', path: 'revert/commit' }, 'failed opencode_revert_kept_elsewhere'],
] as const) {
  test(`${operationId} when another client ${other.method === 'DELETE' ? 'cancelled' : 'kept'} the stage first reports what OpenCode did`, { timeout: 30_000 }, async () => {
    const harness = await createOpenCodeHarness({ events: [TURNS], sessions: openCodeResumableSession(), messages: { [OPENCODE_TEST_SESSION]: MESSAGES } },
      { options: { fetch: racing(write, other) } });
    try {
      const session = await harness.createSession();
      for (const turn of ['1', '2']) await collectOpenCodeTurn(session, openCodeTurn('Work', turn));
      assert.match(await operate(session, 'revert-last-turn'), /^completed /u);
      assert.equal(await operate(session, operationId), expected);
    } finally {
      await harness.dispose();
    }
  });
}
