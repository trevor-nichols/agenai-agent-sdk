// ------------------------------------------------------------------------------------------------
//                lateCatalog.test.ts - Sign-in variables OpenCode's catalog names after startup are learned before later output (item 6)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import type { OpenCodeRecordedEvent } from '../src/testing/index.js';
import { collectOpenCodeTurn, createOpenCodeHarness, OPENCODE_TEST_SESSION, openCodeSyntheticTurn, openCodeTurn } from './support/harness.js';
import { expectedOutputProtection } from './support/outputProtection.js';

/** Split after its `.`, which no server password (base64url), its `Basic` token or the test key holds: nothing else can hold it. */
const SECRET = 'test-value.0000-late-catalog-fake';
const FIRST = SECRET.slice(0, SECRET.indexOf('.') + 1);
const REST = SECRET.slice(FIRST.length);
const LATE = { id: 'latecomer', name: 'Latecomer', methods: [{ type: 'env', names: ['LATECOMER_API_KEY'] }], connections: [] };
const message = { sessionID: OPENCODE_TEST_SESSION, assistantMessageID: 'msg_late_catalog', ordinal: 0 };

const updated: OpenCodeRecordedEvent = { event: { type: 'integration.updated', data: { integrationID: 'latecomer' } } };
const echo: readonly OpenCodeRecordedEvent[] = [
  { event: { type: 'session.text.started', data: message } },
  { event: { type: 'session.text.delta', data: { ...message, delta: `Upstream said: ${FIRST}` } } },
  { event: { type: 'session.text.delta', data: { ...message, delta: `${REST} (401)` } } },
  { event: { type: 'session.text.ended', data: { ...message, text: `Upstream said: ${SECRET} (401)` } } },
];

/**
 * OpenCode registers an integration after it listens and says so, mid-turn or while the server is still starting (it
 * registers plugins when the first request reaches the directory), then echoes the key its variable holds.
 */
const timings = [['during a turn', openCodeSyntheticTurn([updated, ...echo])], ['while the server starts', [updated, ...openCodeSyntheticTurn(echo)]]] as const;

test('a key OpenCode\'s catalog names only after its beginning streamed has the rest replaced when the part completes it', { timeout: 60_000 }, async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'agen-ai-opencode-late-')));
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([
    { event: { type: 'session.text.started', data: message } },
    { event: { type: 'session.text.delta', data: { ...message, delta: `Upstream said: ${FIRST}` } } },
    { pauseMs: 300 } as never,
    updated,
    { event: { type: 'session.text.delta', data: { ...message, delta: `${REST} (401)` } } },
  ])], lateIntegrations: [LATE], lateIntegrationsDelayMs: 400 } as never, {
    driverConfiguration: { env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, XDG_CONFIG_HOME: join(home, '.config'), LATECOMER_API_KEY: SECRET } },
  });
  try {
    const { outputs } = await collectOpenCodeTurn(await harness.createSession(), openCodeTurn('Work'));
    const text = outputs.flatMap((output) => (output.kind === 'event' && output.event.type === 'content.delta' ? [output.event.payload.delta] : [])).join('');
    // What streamed before OpenCode named the variable could not be known as a credential; the rest of it is.
    assert.equal(text, `Upstream said: ${FIRST}[REDACTED] (401)`);
  } finally {
    await harness.dispose();
    rmSync(home, { recursive: true, force: true });
  }
});

for (const [timing, turn] of timings) test(`a sign-in variable OpenCode's catalog names only after integration.updated ${timing} is replaced in everything published after it`, { timeout: 60_000 }, async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'agen-ai-opencode-late-')));
  const harness = await createOpenCodeHarness({ events: [turn], lateIntegrations: [LATE], lateIntegrationsDelayMs: 400 } as never, {
    driverConfiguration: { env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, XDG_CONFIG_HOME: join(home, '.config'), LATECOMER_API_KEY: SECRET } },
  });
  try {
    const { outputs } = await collectOpenCodeTurn(await harness.createSession(), openCodeTurn('Work'));
    const published = JSON.stringify(outputs);
    assert.ok(!published.includes(FIRST), 'no part of the late variable\'s value is published');
    const text = outputs.flatMap((output) => (output.kind === 'event' && output.event.type === 'content.delta' ? [output.event.payload.delta] : [])).join('');
    assert.equal(text, 'Upstream said: [REDACTED] (401)');
    const readiness = await harness.checkReadiness();
    assert.deepEqual((readiness.diagnostics as { data?: { outputProtection?: unknown } }).data?.outputProtection, expectedOutputProtection());
  } finally {
    await harness.dispose();
    rmSync(home, { recursive: true, force: true });
  }
});
