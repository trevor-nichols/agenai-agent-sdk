// ------------------------------------------------------------------------------------------------
//                threadHistoryTolerance.test.ts - A turn status a newer Codex adds, in the history a branch is verified against - Dependencies: displayPlanting
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  parseAgentProviderConversationId,
  parseAgentProviderHistoryAnchor,
  parseAgentSessionId,
  parseAgentTurnId,
} from '@agen-ai/agent-protocol';

import type { CodexAppServerInboundMessage, CodexAppServerRequest } from '../src/node/protocol.js';
import { codexSessionInput } from './support/codexHarness.js';
import { withPlantingInstance } from './support/displayPlanting.js';

/** A source thread whose middle turn has a status a newer Codex added. */
const TURNS = [{ id: 'turn-1', status: 'completed' }, { id: 'turn-2', status: 'syntheticNewerStatus' }, { id: 'turn-3', status: 'completed' }];

const thread = (id: string, sessionId: string, forkedFromId: string | null, turns: readonly object[]) =>
  ({ thread: { id, sessionId, forkedFromId, turns } });

/** The child's binding when the branch through `anchor` opened, or the failure that refused it. */
async function branchThrough(anchor: string): Promise<unknown> {
  let lastTurnId: unknown;
  const answers = {
    'thread/read': (request: CodexAppServerRequest) => ({ id: request.id, result: request.params?.threadId === 'thread-child'
      ? thread('thread-child', 'thread-child', 'thread-source', TURNS.slice(0, TURNS.findIndex((turn) => turn.id === lastTurnId) + 1))
      : thread('thread-source', 'native-session-source', null, TURNS) }) as CodexAppServerInboundMessage,
    'thread/fork': (request: CodexAppServerRequest) => {
      lastTurnId = request.params?.lastTurnId;
      return { id: request.id, result: thread('thread-child', 'thread-child', 'thread-source', []) } as CodexAppServerInboundMessage;
    },
  };
  return withPlantingInstance({ answers }, async (codex) => {
    const branching = codex.instance.adapter.branching;
    assert.equal(branching.kind, 'through_turn');
    if (branching.kind !== 'through_turn') return undefined;
    return Promise.resolve(branching.branchSession({
      ...codexSessionInput(codex),
      source: {
        sessionId: parseAgentSessionId('codex-history-source'),
        binding: { conversationId: parseAgentProviderConversationId('thread-source') },
        throughTurn: { turnId: parseAgentTurnId('codex-history-turn'), historyAnchor: parseAgentProviderHistoryAnchor(anchor) },
      },
    })).then((session) => session.binding.conversationId, (error: unknown) => error);
  });
}

test('a source turn with a status a newer Codex added stays in the history a later branch is verified against', async () => {
  assert.equal(await branchThrough('turn-3'), 'thread-child');
});

test('a turn with a status a newer Codex added is never taken for a completed branch anchor', async () => {
  const failure = await branchThrough('turn-2');

  assert.ok(failure instanceof Error);
  assert.equal(failure.message, 'Codex branch history anchor is not a completed turn.');
});
