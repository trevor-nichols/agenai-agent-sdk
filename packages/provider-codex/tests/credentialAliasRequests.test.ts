// ------------------------------------------------------------------------------------------------
//                credentialAliasRequests.test.ts - A credential in a request's own identifiers: the request reaches the application, the answer reaches Codex - Dependencies: credentialDifferential, credentialDifferentialTurns
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentEvent, AgentRequest } from '@agen-ai/agent-protocol';

import { codexRecord } from '../src/node/protocol.js';
import { differences, type DifferentialRun } from './support/credentialDifferential.js';
import { SCRIPTED_REQUEST_TURNS, renamedIn, replayTurn } from './support/credentialDifferentialTurns.js';
import { matrixCredentialRoutes, PLANTED_CREDENTIALS, PLANT_POSITIONS, plantValue, withPlantingInstance } from './support/displayPlanting.js';
import { inBatches, PLANTING_TURNS, playTurn } from './support/plantedTurns.js';

const TURNS = { ...PLANTING_TURNS, ...SCRIPTED_REQUEST_TURNS };

/** Each request kind's identifiers that the provider maps itself, and whether Codex reads the identifier back in the answer. */
const IDENTIFIERS: readonly (readonly [turn: keyof typeof TURNS, identifier: string, answered: boolean])[] = [
  ['runtime-events approval', 'approval-1', true],
  ['runtime-events approval', 'command-1', false],
  ['runtime-events approval', 'accept', true],
  ['runtime-events approval', 'acceptWithExecpolicyAmendment', true],
  ['runtime-events approval', 'applyNetworkPolicyAmendment', true],
  ['runtime-events approval', 'decline', true],
  ['runtime-events question', 'input-1', true],
  ['runtime-events question', 'tool-1', false],
  ['runtime-events question', 'project', true],
  ['runtime-events question', 'AgenAI', true],
  ['native-subagent-turn', 'approval-1', true],
  ['native-subagent-turn', 'command-1', false],
  ['native-subagent-turn', 'acceptForSession', true],
  ['native-subagent-turn', 'cancel', true],
  ['file-change-turn', 'exec-6353c879-9932-4fab-b0ec-4f8b65da584d', false],
  ['subagent command approval', 'child-approval', true],
  ['subagent command approval', 'child-command', false],
  ['subagent command approval', 'child-approval-id', false],
  ['subagent command approval', 'thread-child', false],
  ['subagent command approval', 'turn-child', false],
  ['subagent command approval', 'accept', true],
  ['subagent command approval', 'acceptWithExecpolicyAmendment', true],
  ['subagent permissions', 'child-permissions', true],
  ['subagent permissions', 'child-permissions-tool', false],
  ['subagent permissions', 'thread-child', false],
  ['subagent MCP form', 'child-elicitation', true],
  ['subagent MCP form', 'thread-child', false],
  ['subagent MCP form', 'turn-child', false],
  ['subagent MCP form', 'ticketTitle', true],
  ['subagent MCP form', 'ticketPriority', true],
  ['subagent MCP form', 'priority-high', true],
  ['subagent MCP form', 'ticketLabels', true],
  ['subagent MCP form', 'label-feature', true],
];

const eventsIn = (run: Pick<DifferentialRun, 'published'>): AgentEvent[] => run.published.flatMap((output) => {
  const { event } = output as { event?: AgentEvent };
  return event === undefined ? [] : [event];
});

/** The request as the application can act on it: its kind, and how many options it offers, per field for a form. */
function offered(run: DifferentialRun): unknown[] {
  return eventsIn(run).flatMap((event) => event.type === 'request.opened' ? [event.payload.request] : []).map((request: AgentRequest) =>
    request.requestKind === 'approval'
      ? ['approval', request.options.length]
      : ['elicitation', request.fields.map((field) => [field.kind, 'options' in field ? field.options.length : 0])]);
}

/** What the provider answered Codex's requests with. */
const replies = (run: DifferentialRun): unknown[] => run.sent.flat().filter((message) => !('method' in (message as object)));

const outcome = (run: Pick<DifferentialRun, 'published'>): unknown[] => eventsIn(run).flatMap((event) => event.type === 'turn.completed' ? [event.payload.outcome] : []);

for (const [turn, identifier, answered] of IDENTIFIERS) {
  test(`a credential in the ${turn} request's identifier ${identifier}: the application gets the request, Codex gets its own value back, and the turn ends as with an ordinary value`, async () => {
    const cases = matrixCredentialRoutes().flatMap(([credential, ordinary]) => PLANT_POSITIONS.flatMap((position) =>
      [false, true].map((split) => ({ credential, ordinary, position, split }))));
    await inBatches(cases, 12, async ({ credential, ordinary, position, split }) => {
      const input = { split, harnessLogin: credential === PLANTED_CREDENTIALS.openAiEnvironment };
      const [withOrdinary, withCredential] = await Promise.all([
        replayTurn(renamedIn(TURNS[turn]!, identifier, ordinary, position), ordinary, input),
        replayTurn(renamedIn(TURNS[turn]!, identifier, credential, position), credential, input),
      ]);

      assert.notDeepEqual(offered(withOrdinary), []);
      assert.deepEqual(offered(withCredential), offered(withOrdinary));
      const reply = JSON.stringify(replies(withOrdinary));
      assert.equal(reply.includes(ordinary), answered);
      assert.equal(JSON.stringify(replies(withCredential)), reply.split(ordinary).join(credential));
      assert.deepEqual(outcome(withOrdinary), ['completed']);
      assert.deepEqual(outcome(withCredential), outcome(withOrdinary));
      if (identifier === 'thread-child') {
        const childId = plantValue(identifier, credential, position);
        const states = withCredential.published.flatMap((output) => {
          const data = codexRecord(codexRecord(codexRecord(output).evidence).data);
          const found = codexRecord(data.item).agentsStates;
          return Array.isArray(found) ? found : [];
        });
        assert.ok(states.some((entry) => codexRecord(entry).threadId === childId
          && codexRecord(codexRecord(entry).state).status === 'running'));
      }
      assert.deepEqual(differences({ run: withOrdinary, value: ordinary }, { run: withCredential, value: credential }), { problems: [], refused: [] });
    });
  });
}

test('the same native command reference is verbatim in different registries and sessions', async () => {
  const credential = PLANTED_CREDENTIALS.namedVariable;
  const native = `command-1${credential}`;
  const turn = renamedIn(PLANTING_TURNS['native-subagent-turn']!, 'command-1', credential, 'end');
  const run = () => withPlantingInstance({ turnsByPrompt: { first: turn, second: turn } }, async (codex) => {
    for (const prompt of ['first', 'second']) {
      const played = await playTurn(codex, prompt);
      assert.deepEqual(outcome(played), ['completed']);
      const refs = played.events.filter((event) => event.type === 'item.started' && event.payload.itemKind === 'command_execution')
        .map((event) => event.providerRefs?.itemId);
      assert.deepEqual(refs, ['child-command', native]);
    }
  });
  await run();
  await run();
});
