// ------------------------------------------------------------------------------------------------
//                credentialCuts.test.ts - Text cut to a bound is replaced first, so no credential's beginning survives (D32)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { collectOpenCodeTurn, createOpenCodeHarness, OPENCODE_TEST_SESSION, openCodeSyntheticTurn, openCodeTurn } from './support/harness.js';
import { assertNoCredential } from './support/planting.js';
import { streamedItems } from './support/publishedView.js';

const KEY = 'sk-test-only-cut-0000000000-fake';

test('text held back as a credential\'s possible beginning is published when its part closes with the turn, never ended', { timeout: 30_000 }, async () => {
  const message = { sessionID: OPENCODE_TEST_SESSION, assistantMessageID: 'msg_held0001', ordinal: 0 };
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([
    { event: { type: 'session.text.started', data: message } },
    { event: { type: 'session.text.delta', data: { ...message, delta: 'Two failing tests' } } },
  ])], credentialValue: KEY }, { driverConfiguration: { credentials: { providerEnv: { OPENAI_API_KEY: KEY } } } });
  try {
    const { outputs } = await collectOpenCodeTurn(await harness.createSession(), openCodeTurn('Work'));
    assert.deepEqual(streamedItems(outputs), ['Two failing tests']);
  } finally {
    await harness.dispose();
  }
});

test('a prompt summary is the whole prompt settled, then cut between units: the key\'s placeholder that does not fit is left out whole', { timeout: 30_000 }, async () => {
  const harness = await createOpenCodeHarness({ events: ['native-turn'], credentialValue: KEY },
    { driverConfiguration: { credentials: { providerEnv: { OPENAI_API_KEY: KEY } } } });
  try {
    // The protocol bounds each text part; the summary joins them, so it can pass its own bound.
    const parts = [{ type: 'text' as const, text: 'x'.repeat(1_500) }, { type: 'text' as const, text: `${'y'.repeat(494)}${KEY} and more` }];
    const { summary: _summary, ...turn } = openCodeTurn('unused');
    const { events } = await collectOpenCodeTurn(await harness.createSession(), { ...turn, parts },
      (request) => request.requestKind === 'approval' ? { requestKind: 'approval', requestId: request.requestId, disposition: 'selected', optionId: 'once' as never } : 'skip');
    const started = events.find((event) => event.type === 'turn.started');
    const message = started?.type === 'turn.started' ? started.payload.message : undefined;
    // The whole key is one placeholder in the settled prompt; it would end five characters past the bound.
    assert.equal(message, `${'x'.repeat(1_500)}\n${'y'.repeat(494)}`);
    assertNoCredential('turn', events, KEY.slice(0, Math.ceil(KEY.length / 2)));
  } finally {
    await harness.dispose();
  }
});

// Review 43 B (D56 rule (4)): OpenCode continues a cut response in a new message, so a part that is all a run from inside
// the key, cut before the key's end, is replaced from half of the key on, as a suffix is: 28 of its 32 characters.
test('a continued part that is all 28 characters from inside a 32-character key, cut before its end, is replaced', { timeout: 30_000 }, async () => {
  assert.equal(KEY.length, 32);
  const message = { sessionID: OPENCODE_TEST_SESSION, assistantMessageID: 'msg_cut_inside01', ordinal: 0 };
  const run = KEY.slice(2, 30);
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([
    { event: { type: 'session.text.started', data: message } },
    ...[...run].map((delta) => ({ event: { type: 'session.text.delta', data: { ...message, delta } } })),
    { event: { type: 'session.text.ended', data: { ...message, text: run } } },
  ])], credentialValue: KEY }, { driverConfiguration: { credentials: { providerEnv: { OPENAI_API_KEY: KEY } } } });
  try {
    const { outputs } = await collectOpenCodeTurn(await harness.createSession(), openCodeTurn('Continue'));
    assert.deepEqual(streamedItems(outputs), ['[REDACTED]']);
  } finally {
    await harness.dispose();
  }
});

// Review 44 B: the same run, streamed in a piece a repeated start opens and followed by `next line` in that piece, is
// replaced whatever follows it.
test('a resent piece of 28 characters from inside a 32-character key, then a next line, has the run replaced', { timeout: 30_000 }, async () => {
  const message = { sessionID: OPENCODE_TEST_SESSION, assistantMessageID: 'msg_cut_followed', ordinal: 0 };
  const piece = `${KEY.slice(2, 30)}\nnext line`;
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([
    { event: { type: 'session.text.started', data: message } },
    { event: { type: 'session.text.delta', data: { ...message, delta: 'lead ' } } },
    { event: { type: 'session.text.started', data: message } },
    ...[...piece].map((delta) => ({ event: { type: 'session.text.delta', data: { ...message, delta } } })),
    { event: { type: 'session.text.ended', data: { ...message, text: piece } } },
  ])], credentialValue: KEY }, { driverConfiguration: { credentials: { providerEnv: { OPENAI_API_KEY: KEY } } } });
  try {
    const { outputs } = await collectOpenCodeTurn(await harness.createSession(), openCodeTurn('Continue'));
    assert.deepEqual(streamedItems(outputs), ['lead ', '[REDACTED]\nnext line']);
  } finally {
    await harness.dispose();
  }
});
