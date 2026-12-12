// ------------------------------------------------------------------------------------------------
//                itemOutcome.test.ts - One outcome function over every item's native evidence (checklist 4, 10)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentEvent } from '@agen-ai/agent-protocol';

import { claudeCodeItemOutcome, type ClaudeCodeItemEvidence } from '../src/node/mapping/outcome.js';
import { approve, openTestInstance, openTestSession, runTestTurn } from './support/harness.js';
import { editedRecording, type RecordedEvent } from './support/recordings.js';

/** The rule as stated: success only from Claude's report with every flag known and nothing saying failure. */
function oracle(evidence: ClaudeCodeItemEvidence): string | undefined {
  const known = (flag: unknown) => flag === false || flag === undefined;
  const canceled = evidence.reported && evidence.interrupted === true;
  const failed = evidence.denied === true || (evidence.reported && evidence.error === true);
  if (canceled) return 'canceled';
  if (failed) return 'failed';
  if (evidence.reported && known(evidence.error) && known(evidence.interrupted)) return 'completed';
  if (evidence.ending === undefined) return undefined;
  return evidence.ending === 'canceled' ? 'canceled' : 'failed';
}

test('every combination of native evidence, unknown and absent values included, gets the oracle\'s outcome', () => {
  let cases = 0;
  for (const reported of [true, false]) {
    for (const error of [true, false, undefined, null, 'yes', 1]) {
      for (const interrupted of [true, false, undefined, 'no']) {
        for (const denied of [true, false, undefined]) {
          for (const ending of [undefined, 'completed', 'failed', 'canceled'] as const) {
            const evidence = { reported, error, interrupted, denied, ending };
            const outcome = claudeCodeItemOutcome(evidence);
            assert.equal(outcome, oracle(evidence), JSON.stringify(evidence));
            if (!reported || ![false, undefined].includes(error as never)) assert.notEqual(outcome, 'completed', JSON.stringify(evidence));
            cases += 1;
          }
        }
      }
    }
  }
  assert.equal(cases, 2 * 6 * 4 * 3 * 4);
});

const DENIED_RESULT = 108;
const statusOf = (events: readonly AgentEvent[], tool: string) => events.filter((event) => event.type === 'item.completed'
  && (event.providerRefs as { itemId?: string } | undefined)?.itemId?.endsWith(tool))
  .map((event) => (event.payload as { status: string }).status);

async function nativeTurn(t: Parameters<typeof openTestInstance>[0], change: (events: RecordedEvent[]) => RecordedEvent[] | void) {
  const { instance, directory } = await openTestInstance(t, [editedRecording('native-turn', change)]);
  const { session } = await openTestSession(instance, directory);
  const turn = await runTestTurn(session as never, 'Go.', approve('allow-once'));
  await session.close({ reason: 'shutdown' });
  return turn.events;
}

test('a tool use Claude denied, whose result never arrives, is failed, never completed', { timeout: 20_000 }, async (t) => {
  const events = await nativeTurn(t, (events) => events.filter((_event, index) => index !== DENIED_RESULT));
  assert.equal((events.at(-1)!.payload as { outcome: string }).outcome, 'completed');
  assert.deepEqual(statusOf(events, 'toolu_fake0006'), ['failed']);
});

test('a tool use whose result never arrives on a completed turn is failed, never completed', { timeout: 20_000 }, async (t) => {
  const events = await nativeTurn(t, (events) => {
    events[245]!.message.permission_denials = [];
    return events.filter((_event, index) => index !== DENIED_RESULT);
  });
  assert.deepEqual(statusOf(events, 'toolu_fake0006'), ['failed']);
});

test('a result whose is_error Claude set to an unrecognized value stays open, and the turn\'s end never makes it success', { timeout: 20_000 }, async (t) => {
  const events = await nativeTurn(t, (events) => { events[23]!.message.message.content[0].is_error = 'maybe'; });
  assert.deepEqual(statusOf(events, 'toolu_fake0001'), ['failed']);
  const completion = (tool: string) => events.findIndex((event) => event.type === 'item.completed'
    && (event.providerRefs as { itemId?: string } | undefined)?.itemId?.endsWith(tool));
  assert.ok(completion('toolu_fake0001') > completion('toolu_fake0011'), 'open past its own result, settled at the turn\'s end');
});
