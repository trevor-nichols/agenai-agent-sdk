// ------------------------------------------------------------------------------------------------
//                displayCredentialSinglePass.test.ts - Codex's text is read once for credentials, so a placeholder never forms a match replaced again - Dependencies: credentialDifferential, displayPlanting
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { CodexAppServerInboundMessage } from '../src/node/protocol.js';
import type { CodexRecordedTurn } from '../src/testing/index.js';
import { replay } from './support/credentialDifferential.js';
import { PLANTED_CREDENTIALS } from './support/displayPlanting.js';
import { playTurn } from './support/plantedTurns.js';
import { turnCompleted, turnStarted } from './support/subagentTurn.js';

const CREDENTIAL = PLANTED_CREDENTIALS.codexApiKey;
/** A second credential of the instance: the placeholder for the first, with the text Codex wrote after it, spells it. */
const FORMED = 'TED]-tail-synthetic-0123456789';
const NATIVE = `Before ${CREDENTIAL}-tail-synthetic-0123456789 after. Quoted [REDAC${CREDENTIAL}TED] and [REDACTED]${CREDENTIAL}. `
  + 'Codex quoted [REDACTED]-tail-synthetic-0123456789 itself.';
const SHOWN = 'Before [REDACTED]-tail-synthetic-0123456789 after. Quoted [REDAC[REDACTED]TED] and [REDACTED][REDACTED]. '
  + 'Codex quoted [REDAC[REDACTED] itself.';

/** An assistant message streamed in three deltas, cut inside the first credential and inside the second, then completed whole. */
function messageTurn(): CodexRecordedTurn {
  const at = { threadId: 'thread-message', turnId: 'turn-message' };
  const cuts = [NATIVE.indexOf(CREDENTIAL) + 5, NATIVE.lastIndexOf(FORMED) + 2];
  const deltas = [NATIVE.slice(0, cuts[0]), NATIVE.slice(cuts[0], cuts[1]), NATIVE.slice(cuts[1])];
  const item = (text: string) => ({ type: 'agentMessage', id: 'message-planted', text });
  return {
    ...at,
    beforeApproval: [
      turnStarted(at.threadId, at.turnId),
      { method: 'item/started', params: { ...at, item: item('') } },
      ...deltas.map((delta): CodexAppServerInboundMessage => ({ method: 'item/agentMessage/delta', params: { ...at, itemId: 'message-planted', delta } })),
      { method: 'item/completed', params: { ...at, item: item(NATIVE) } },
      turnCompleted(at.threadId, at.turnId),
    ],
    afterApproval: [],
  };
}

type Delta = { event: { type: 'content.delta'; payload: { delta: string } } };
const isDelta = (output: unknown): output is Delta => (output as Partial<Delta> | null)?.event?.type === 'content.delta';

function stringsIn(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (value === null || typeof value !== 'object') return [];
  return Object.values(value).flatMap(stringsIn);
}

for (const [variant, input] of [
  ['with a display policy', { policy: true }],
  ['without a display policy', { policy: false }],
  ['with each line holding the credential cut across two stdout and two stderr chunks', { policy: true, split: true }],
] as const) {
  test(`${variant}, a placeholder that spells another credential with Codex's next text stays, and a credential beside placeholder-like text is replaced`, async () => {
    const run = await replay({ ...input, env: { CODEX_ACCESS_TOKEN: FORMED }, turnsByPrompt: { planted: messageTurn() } },
      async (codex) => (await playTurn(codex, 'planted')).published);

    assert.equal(run.published.filter(isDelta).map((output) => output.event.payload.delta).join(''), SHOWN);
    const whole = stringsIn(run.published.filter((output) => !isDelta(output))).filter((text) => text.includes('REDAC'));
    assert.ok(whole.length > 0);
    assert.deepEqual(whole.filter((text) => text !== SHOWN), []);
    if (input.policy) {
      const seen = run.callbacks.flatMap((value, index) => typeof value === 'string' ? [[value, (run.callbacks[index + 1] as { field: string }).field] as const] : []);
      assert.equal(seen.filter(([, field]) => field === 'assistant_text').map(([value]) => value).join(''), SHOWN);
      assert.deepEqual(seen.filter(([value, field]) => field !== 'assistant_text' && value.includes('REDAC')), []);
    }
    if (input.split) {
      assert.ok(run.stderr.join('').includes(JSON.stringify(SHOWN)));
      assert.equal(run.stderr.join('').includes(CREDENTIAL), false);
    }
  });
}
