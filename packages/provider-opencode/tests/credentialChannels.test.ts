// ------------------------------------------------------------------------------------------------
//                credentialChannels.test.ts - Each native channel holds its own credential prefix, compared with no credential (item 6)
// ------------------------------------------------------------------------------------------------

import { realpathSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { OPENCODE_CREDENTIAL_PLACEHOLDER as PLACEHOLDER } from '../src/node/credentials.js';
import type { OpenCodeRecordedEvent } from '../src/testing/index.js';
import { assertSameReplay, readOutputs, type ReplayRecord } from './support/differential.js';
import { collectOpenCodeTurn, createOpenCodeHarness, OPENCODE_TEST_SESSION, openCodeSyntheticTurn, openCodeTurn } from './support/harness.js';

const KEY = 'sk-test-channel-0000000000-fake';
const HALF = 13;

function part(id: string, kind: 'text' | 'reasoning') {
  const data = { sessionID: OPENCODE_TEST_SESSION, assistantMessageID: id, ordinal: 0 };
  return {
    started: { event: { type: `session.${kind}.started`, data } },
    delta: (delta: string) => ({ event: { type: `session.${kind}.delta`, data: { ...data, delta } } }),
    ended: (text: string) => ({ event: { type: `session.${kind}.ended`, data: { ...data, text } } }),
  } as const;
}

/** The key's beginning ends a text delta, and its rest comes first on another channel, the reasoning stream. */
function channelSwitch(): readonly OpenCodeRecordedEvent[] {
  const text = part('msg_channel_text', 'text');
  const reasoning = part('msg_channel_reasoning', 'reasoning');
  return openCodeSyntheticTurn([text.started, reasoning.started, text.delta(`Using ${KEY.slice(0, HALF)}`),
    reasoning.delta(`${KEY.slice(HALF)} is the rest`), text.delta(' and more.'), text.ended(`Using ${KEY.slice(0, HALF)} and more.`),
    reasoning.ended(`${KEY.slice(HALF)} is the rest`)]);
}

/** Ordinary text that ends with the key's beginning: in a part that ends, one the turn closes, and one OpenCode rewrites. */
function endingWithPrefix(): readonly OpenCodeRecordedEvent[] {
  const ended = part('msg_prefix_ended', 'text');
  const closed = part('msg_prefix_closed', 'text');
  const rewritten = part('msg_prefix_rewritten', 'reasoning');
  return openCodeSyntheticTurn([ended.started, ended.delta('Run the sk-te'), ended.ended('Run the sk-te'),
    rewritten.started, rewritten.delta('Check sk-'), rewritten.ended('Checked.'), closed.started, closed.delta('Keys start with sk-')]);
}

async function replay(events: readonly OpenCodeRecordedEvent[], key: string | undefined): Promise<ReplayRecord> {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'agen-ai-opencode-channels-')));
  const harness = await createOpenCodeHarness({ events: [events], ...(key ? { credentialValue: key } : {}) }, { driverConfiguration: key
    ? { credentials: { providerEnv: { OPENAI_API_KEY: key } } }
    : { credentials: 'harness-login', env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home } } });
  try {
    const { outputs } = await collectOpenCodeTurn(await harness.createSession(), openCodeTurn('Work'));
    return { public: { outputs: readOutputs(outputs) },
      writes: harness.requests().filter((entry) => entry.kind === 'request' && entry.method !== 'GET').map(({ method, path, body }) => ({ method, path, body })),
      roots: [harness.root, home] };
  } finally {
    await harness.dispose();
    rmSync(home, { recursive: true, force: true });
  }
}

// The reasoning part begins with the key's last 18 of 31 characters: OpenCode continues a cut response in a new value, so
// that start is replaced (D56 rule (4)), whichever channel it arrives on.
const CONTINUED: readonly (readonly [string, string])[] = [[`${KEY.slice(HALF)} is the rest`, `${PLACEHOLDER} is the rest`]];

for (const [name, events, splits] of [['a channel switch in the middle of the key', channelSwitch, CONTINUED],
  ['ordinary text ending with the key\'s beginning', endingWithPrefix, []]] as const) {
  test(`${name} publishes what the same traffic publishes with no credential configured, the key's own replacements aside`, { timeout: 30_000 }, async () => {
    assertSameReplay(name, { credential: await replay(events(), KEY), ordinary: await replay(events(), undefined),
      values: { credential: KEY, ordinary: KEY, placeholder: PLACEHOLDER, splits } });
  });
}
