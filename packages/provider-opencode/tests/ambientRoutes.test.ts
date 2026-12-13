// ------------------------------------------------------------------------------------------------
//                ambientRoutes.test.ts - A launched server's stores, learned whole, and the providers it reports it can use (item 6, D59)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import type { OpenCodeRecordedEvent } from '../src/testing/index.js';
import { collectOpenCodeTurn, createOpenCodeHarness, OPENCODE_TEST_SESSION, openCodeSyntheticTurn, openCodeTurn } from './support/harness.js';

const KEY = 'AKIAROUTEDPROF00';
const SECRET = 'literal-routed-secret-0000';
const UNTRACED = 'ambient_credentials_untraced';
const message = { sessionID: OPENCODE_TEST_SESSION, assistantMessageID: 'msg_routes0001', ordinal: 0 };
const BEDROCK = { id: 'amazon-bedrock', integrationID: 'amazon-bedrock', name: 'Amazon Bedrock', activation: 'enabled',
  package: '@opencode/ai/providers/amazon-bedrock', settings: { region: 'us-east-1' } };
const OPENCODE = { id: 'opencode', integrationID: 'opencode', name: 'OpenCode', activation: 'enabled', package: '@opencode/ai/providers/openai-compatible',
  settings: {} };

/** OpenCode's reply, as an upstream error body might echo a profile's keys, with any notices before it. */
function replying(text: string, notices: readonly Readonly<Record<string, unknown>>[] = []): readonly OpenCodeRecordedEvent[] {
  return openCodeSyntheticTurn([
    ...notices.map((notice) => ({ event: notice as never })),
    { event: { type: 'session.text.started', data: message } },
    { event: { type: 'session.text.delta', data: { ...message, delta: text } } },
    { event: { type: 'session.text.ended', data: { ...message, text } } },
  ]);
}

/** One turn on a server the instance launched, with a `work` profile in its home; what it published, and readiness's reasons after it. */
async function published(scenario: Readonly<Record<string, unknown>>, notices: readonly Readonly<Record<string, unknown>>[] = [],
  configured = false): Promise<Readonly<{ text: string; reasons: readonly string[] }>> {
  const harness = await createOpenCodeHarness({ events: [replying(`signed with ${KEY} and ${SECRET}.`, notices)], ...scenario,
    // A document with no path: its text is unknown, but what OpenCode reports of it still names the provider.
    ...(configured ? { config: [{ type: 'document', info: { providers: { 'amazon-bedrock': { settings: { profile: 'work' } } } } }] } : {}),
  } as never);
  try {
    mkdirSync(join(harness.home, '.aws'));
    writeFileSync(join(harness.home, '.aws', 'credentials'), `[work]\naws_access_key_id = ${KEY}\naws_secret_access_key = ${SECRET}\n`);
    const { events } = await collectOpenCodeTurn(await harness.createSession(), openCodeTurn('Read'));
    const readiness = await harness.instance.checkReadiness();
    const protection = (readiness.diagnostics as { data?: { outputProtection?: { reasons?: readonly string[] } } } | undefined)?.data?.outputProtection;
    return { text: JSON.stringify(events), reasons: protection?.reasons ?? [] };
  } finally {
    await harness.dispose();
  }
}

test('a launched server\'s AWS profile keys are replaced whether or not OpenCode can use a Bedrock provider; the providers its handshake '
  + 'reads decide only whether the keys the SDK derives (instance metadata here) are untraced', { timeout: 30_000 }, async () => {
  for (const [providers, untraced] of [[[OPENCODE, BEDROCK], true], [[OPENCODE], false]] as const) {
    const { text, reasons } = await published({ providers: { data: providers } });
    assert.ok(!text.includes(KEY) && !text.includes(SECRET), JSON.stringify(providers));
    assert.equal(reasons.includes(UNTRACED), untraced, JSON.stringify(providers));
  }
});

test('provider.updated reads OpenCode\'s providers again: a Bedrock provider it reports only then makes the derived keys untraced', { timeout: 30_000 },
  async () => {
  const reads = [{ data: [OPENCODE] }, { data: [OPENCODE, BEDROCK] }];
  assert.equal((await published({ providerReads: reads }, [{ type: 'provider.updated', data: {} }])).reasons.includes(UNTRACED), true);
  assert.equal((await published({ providerReads: reads })).reasons.includes(UNTRACED), false);
});

test('an OpenCode that has no providers route (404) has its configuration\'s providers judged instead', { timeout: 30_000 }, async () => {
  const fallback = await published({ providersAbsent: true }, [], true);
  assert.ok(!fallback.text.includes(KEY) && !fallback.text.includes(SECRET));
  assert.ok(fallback.reasons.includes(UNTRACED), 'the configured Bedrock provider is one OpenCode can use');
  assert.ok(!fallback.reasons.includes('sign_in_routes_unread'), 'a route OpenCode does not have is no read that failed');
  assert.equal((await published({ providersAbsent: true })).reasons.includes(UNTRACED), false);
});
