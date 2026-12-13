// ------------------------------------------------------------------------------------------------
//                credentialSchemes.test.ts - Only an authorization value's token counts toward D56's half (item 6)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentEvent } from '@agen-ai/agent-protocol';

import type { OpenCodeRecordedEvent } from '../src/testing/index.js';
import { createOpenCodeAttachHarness } from './support/attachHarness.js';
import { createOpenCodeHarness, openCodeSyntheticTurn, openCodeTurn, OPENCODE_TEST_SESSION, runOpenCodeTurn } from './support/harness.js';

const PASSWORD = 'attach-password-0001';
/** The token an attached server's `Basic` authorization carries: 40 characters, so its half is 20. */
const TOKEN = Buffer.from(`opencode:${PASSWORD}`, 'utf8').toString('base64');
/** A declared bearer value: a 32-character token, so its half is 16. */
const BEARER = 'Bearer abcdefghijklmnopqrstuvwxyz012345';

/** Each text is a part of its own that ends where it ends. */
function parts(texts: readonly string[]): readonly OpenCodeRecordedEvent[] {
  return openCodeSyntheticTurn(texts.flatMap((text, ordinal) => {
    const data = { sessionID: OPENCODE_TEST_SESSION, assistantMessageID: 'msg_schemes', ordinal };
    return [{ event: { type: 'session.text.started', data } }, { event: { type: 'session.text.delta', data: { ...data, delta: text } } },
      { event: { type: 'session.text.ended', data: { ...data, text } } }];
  }));
}

const shown = (events: readonly AgentEvent[]) => events.flatMap((event) => event.type === 'content.delta' ? [event.payload.delta] : []).join('');

test('a server password\'s Basic token is replaced from half of the token, the scheme never counted', { timeout: 30_000 }, async () => {
  const texts = [`Authorization: Basic ${TOKEN.slice(0, 17)}`, `Authorization: Basic ${TOKEN.slice(0, 20)}`];
  const harness = await createOpenCodeAttachHarness({ events: [parts(texts)] }, { password: PASSWORD });
  try {
    const events = await runOpenCodeTurn(await harness.createSession(), openCodeTurn('Work'));
    assert.equal(shown(events), `Authorization: Basic ${TOKEN.slice(0, 17)}Authorization: Basic [REDACTED]`);
  } finally {
    await harness.dispose();
  }
});

test('only the token contributes to the D56 cut for an application-declared bearer value', { timeout: 30_000 }, async () => {
  const half = 'Bearer '.length + 16;
  const texts = [`auth ${BEARER.slice(0, half - 1)}`, `auth ${BEARER.slice(0, half)}`];
  const harness = await createOpenCodeHarness({ events: [parts(texts)] }, { options: { extraSecretValues: [BEARER] } });
  try {
    const events = await runOpenCodeTurn(await harness.createSession(), openCodeTurn('Work'));
    assert.equal(shown(events), `${texts[0]}auth [REDACTED]`);
  } finally {
    await harness.dispose();
  }
});
