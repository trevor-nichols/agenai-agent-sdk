// ------------------------------------------------------------------------------------------------
//                credentialViewEnds.test.ts - D56's stream-end threshold by the branch that learned a scheme value (item 6, reviews 28 B and 29 B)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { collectOpenCodeTurn, createOpenCodeHarness, OPENCODE_TEST_SESSION, openCodeSyntheticTurn, openCodeTurn } from './support/harness.js';

async function assistant(headers: Readonly<Record<string, string>>, text: string, extraSecretValues: readonly string[] = []) {
  const written = JSON.stringify({ mcp: { relay: { type: 'remote', url: 'https://relay.invalid/mcp', headers } } });
  const message = { sessionID: OPENCODE_TEST_SESSION, assistantMessageID: 'msg_view_end', ordinal: 0 };
  const harness = await createOpenCodeHarness({ config: [{ type: 'document', info: JSON.parse(written) }], events: [openCodeSyntheticTurn([
    { event: { type: 'session.text.started', data: message } }, { event: { type: 'session.text.delta', data: { ...message, delta: text } } },
    { event: { type: 'session.text.ended', data: { ...message, text } } },
  ])] } as never, { driverConfiguration: { env: { PATH: process.env.PATH ?? '/usr/bin:/bin', OPENCODE_CONFIG_CONTENT: written } },
    options: { extraSecretValues } });
  try {
    const turn = await collectOpenCodeTurn(await harness.createSession(), openCodeTurn('Show the header'));
    return turn.events.flatMap((event) => event.type === 'content.delta' && event.payload.streamKind === 'assistant_text' ? [event.payload.delta] : []).join('');
  } finally {
    await harness.dispose();
  }
}

const CASES: readonly (readonly [string, Readonly<Record<string, string>>, string, string, (readonly string[])?])[] = [
  ['X-Api-Key: Digest tv-0007, ends "Digest tv-"', { 'X-Api-Key': 'Digest tv-0007' }, 'note: Digest tv-', 'note: Digest tv-'],
  ['X-Api-Key: Digest tv-0007, ends "Digest tv-0"', { 'X-Api-Key': 'Digest tv-0007' }, 'note: Digest tv-0', 'note: [REDACTED]'],
  ['Authorization: Bot S0-1234, ends "Bot S0-"', { Authorization: 'Bot S0-1234' }, 'note: Bot S0-', 'note: Bot S0-'],
  ['Authorization: Bot S0-1234, ends "Bot S0-1"', { Authorization: 'Bot S0-1234' }, 'note: Bot S0-1', 'note: [REDACTED]'],
  ['Authorization: Bot tv-0000A, ends "Bot tv"', { Authorization: 'Bot tv-0000A' }, 'note: Bot tv', 'note: Bot tv'],
  ['Authorization: Bot tv-0000A, ends "Bot tv-"', { Authorization: 'Bot tv-0000A' }, 'note: Bot tv-', 'note: Bot tv-'],
  // D56's union (review 29 B): the whole value's own run, past its scheme and half its token, is replaced with the token's.
  ['Authorization: Bot tv-0000A, ends "Bot tv-0"', { Authorization: 'Bot tv-0000A' }, 'note: Bot tv-0', 'note: [REDACTED]'],
  ['Authorization: Bearer tv-0000A, ends "Bearer tv-"', { Authorization: 'Bearer tv-0000A' }, 'note: Bearer tv-', 'note: Bearer tv-'],
  // The spelling without padding is whole-only. The independently admitted token still has a D56 range.
  ['Authorization padded "  Bot tv-0000A  ", ends "Bot tv-"', { Authorization: '  Bot tv-0000A  ' }, 'note: Bot tv-', 'note: Bot tv-'],
  ['Authorization padded "  Bot tv-0000A  ", ends "Bot tv-0"', { Authorization: '  Bot tv-0000A  ' }, 'note: Bot tv-0', 'note: Bot [REDACTED]'],
  ['X-Api-Key padded "\\tDigest tv-0007 ", ends "Digest tv-"', { 'X-Api-Key': '\tDigest tv-0007 ' }, 'note: Digest tv-', 'note: Digest tv-'],
  ['Authorization padded "  Bot tv-0000A  ", ends in it padding and all, "  Bot tv-"', { Authorization: '  Bot tv-0000A  ' }, 'note:  Bot tv-', 'note:  Bot tv-'],
  ['declared "bearer abcdefgh", ends "bearer abc"', {}, 'note: bearer abc', 'note: bearer abc', ['bearer abcdefgh']],
  ['declared "Bearer abcdefgh", ends "Bearer abcd"', {}, 'note: Bearer abcd', 'note: [REDACTED]', ['Bearer abcdefgh']],
  // Review 29 B: item 6's example cut, its token protected on its own too.
  ['X-Db-Password: mutual octopus-river, ends "mutual octo"', { 'X-Db-Password': 'mutual octopus-river' }, 'note: mutual octo', 'note: mutual octo'],
  ['X-Db-Password: mutual octopus-river, ends "mutual octopus"', { 'X-Db-Password': 'mutual octopus-river' }, 'note: mutual octopus', 'note: [REDACTED]'],
];

test('reviews 28 B and 29 B: a stream ending in part of a scheme value counts only its token, by the branch that learned it, each protected value by its own rule (D56\'s union)', { timeout: 120_000 }, async () => {
  const wrong: string[] = [];
  for (const [label, headers, text, expected, declared] of CASES) {
    const got = await assistant(headers, text, declared);
    process.stdout.write(`# ${got === expected ? 'OK ' : 'BAD'} ${label} -> ${JSON.stringify(got)} (expected ${JSON.stringify(expected)})\n`);
    if (got !== expected) wrong.push(`${label}: ${JSON.stringify(got)}, expected ${JSON.stringify(expected)}`);
  }
  assert.deepEqual(wrong, [], wrong.join('\n'));
});
