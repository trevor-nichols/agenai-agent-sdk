// ------------------------------------------------------------------------------------------------
//                disposalHandles.test.ts - No provider timer outlives its instance: retries and holds end at dispose (item 6)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { createOpenCodeCredentialGuard } from '../src/node/credentials.js';
import { parseOpenCodeInstanceConfiguration } from '../src/node/instanceConfiguration.js';
import { collectOpenCodeTurn, createOpenCodeHarness, OPENCODE_TEST_SESSION, openCodeSyntheticTurn, openCodeTurn, until } from './support/harness.js';
import { startedIn, timersDuring } from './support/timers.js';

const message = { sessionID: OPENCODE_TEST_SESSION, assistantMessageID: 'msg_dispose0001', ordinal: 0 };
const reloading = openCodeSyntheticTurn([
  { event: { type: 'config.updated', data: {} } },
  { event: { type: 'session.text.started', data: message } },
  { event: { type: 'session.text.delta', data: { ...message, delta: 'Done.' } } },
  { event: { type: 'session.text.ended', data: { ...message, text: 'Done.' } } },
], 'msg_dispose0001');
const failing = Array.from({ length: 3 }, () => ({ status: 503 }));
const unanswered = Array.from({ length: 8 }, () => ({ delayMs: 600_000 }));

/** Every timer the provider's own code starts while an instance runs `run` and is disposed; those still live after. */
function timersAround(scenario: Readonly<Record<string, unknown>>, requestTimeoutMs: number,
  run: (harness: Awaited<ReturnType<typeof createOpenCodeHarness>>) => Promise<void>, settleMs?: number) {
  return timersDuring(async () => {
    const harness = await createOpenCodeHarness(scenario as never,
      { options: { limits: { requestTimeoutMs, serverStartTimeoutMs: 10_000 } }, driverConfiguration: { credentials: 'harness-login' } });
    try {
      await run(harness);
    } finally {
      await harness.dispose();
    }
  }, settleMs);
}

/** How many configuration reads OpenCode has received. */
const configReads = (harness: Awaited<ReturnType<typeof createOpenCodeHarness>>) => harness.requests()
  .filter((entry) => entry.kind === 'request' && entry.path === '/api/config').length;

// A read's second attempt reaching OpenCode means its first retry wait ran; disposal then comes during the attempts.
test('a configuration read retried after config.updated: disposing during its retries leaves no timer', { timeout: 30_000 }, async () => {
  const timers = await timersAround({ events: [reloading], reloadedConfigReads: failing }, 5_000, async (harness) => {
    const session = await harness.createSession();
    const before = configReads(harness);
    void collectOpenCodeTurn(session, openCodeTurn('Reload')).catch(() => undefined);
    await until(() => configReads(harness) >= before + 2, 'the reload read\'s second attempt');
  });
  assert.ok(startedIn(timers.started, 'serverHandshake.ts'), 'a retry waited');
  assert.deepEqual(timers.live, []);
});

test('a server\'s first configuration read retried: disposing during its retries leaves no timer', { timeout: 30_000 }, async () => {
  const timers = await timersAround({ events: [], configReads: failing }, 5_000, async (harness) => {
    void harness.createSession().catch(() => undefined);
    // The opening reads its configuration twice (its credentials, its settings): a third read is a second attempt.
    await until(() => configReads(harness) >= 3, 'the first read\'s second attempt');
  });
  assert.ok(startedIn(timers.started, 'serverHandshake.ts'), 'a retry waited');
  assert.deepEqual(timers.live, []);
});

test('output held for a reload read OpenCode never answers: disposing while it waits leaves no timer', { timeout: 30_000 }, async () => {
  const timers = await timersAround({ events: [reloading], reloadedConfigReads: unanswered }, 5_000, async (harness) => {
    const session = await harness.createSession();
    const before = configReads(harness);
    void collectOpenCodeTurn(session, openCodeTurn('Reload')).catch(() => undefined);
    await until(() => configReads(harness) > before, 'the reload read');
  });
  assert.ok(startedIn(timers.started, 'outputHolds.ts') || startedIn(timers.started, 'credentials.ts'), 'output waited, bounded');
  assert.deepEqual(timers.live, []);
});

test('a session still starting, OpenCode not yet listening, is stopped by disposal: its start ends and leaves no timer', { timeout: 30_000 }, async () => {
  const timers = await timersAround({ events: [], listenDelayMs: 2_000 }, 5_000, async (harness) => {
    void harness.createSession().catch(() => undefined);
    // The start's bound begins as OpenCode is spawned, which its launch records.
    await until(() => harness.requests().some((entry) => entry.kind === 'launch'), 'OpenCode launched');
  });
  assert.ok(startedIn(timers.started, 'nativeProcess.ts'), 'the start waited for OpenCode to listen');
  assert.deepEqual(timers.live, []);
});

test('disposing the instance right after createSession() is called stops the opening before OpenCode is launched', { timeout: 30_000 }, async () => {
  let launched = false;
  const timers = await timersAround({ events: [] }, 5_000, async (harness) => {
    void harness.createSession().catch(() => undefined);
    await harness.instance.dispose();
    await delay(1_000);
    launched = harness.requests().some((entry) => entry.path === '/api/info');
  });
  assert.equal(launched, false, 'OpenCode was launched after disposal');
  assert.deepEqual(timers.live, []);
});

test('a subscription OpenCode never answers, its headers held, ends when the instance is disposed: disposal returns at once and '
  + 'no fetch or timer is left', { timeout: 60_000 }, async () => {
  let took = 0;
  const timers = await timersAround({ events: [], eventsHeld: true }, 5_000, async (harness) => {
    void harness.createSession().catch(() => undefined);
    await until(() => harness.requests().some((entry) => entry.path === '/api/event'), 'the subscription to start');
    const started = performance.now();
    await harness.instance.dispose();
    took = performance.now() - started;
  });
  assert.ok(took < 2_000, `disposal took ${Math.round(took)} ms`);
  assert.ok(startedIn(timers.started, 'stream.ts'), 'the subscription waited for OpenCode');
  assert.deepEqual(timers.live, []);
});

test('a wait whose read never settles ends when the instance is disposed: its bound\'s timer is cleared', { timeout: 30_000 }, async () => {
  const timers = await timersDuring(async () => {
    const guard = createOpenCodeCredentialGuard(parseOpenCodeInstanceConfiguration({ credentials: 'harness-login', env: {} }), []);
    const read = guard.holding();
    read.sending();
    const waiting = guard.refreshed();
    guard.dispose();
    await waiting;
  });
  assert.ok(startedIn(timers.started, 'outputHolds.ts') || startedIn(timers.started, 'credentials.ts'), 'output waited, bounded');
  assert.deepEqual(timers.live, []);
});

test('output held for a first configuration read OpenCode never answers: disposing while it waits leaves no timer', { timeout: 30_000 }, async () => {
  const timers = await timersAround({ events: [], configReads: unanswered }, 5_000, async (harness) => {
    void harness.createSession().catch(() => undefined);
    // The wait's bound starts as its reads are sent.
    await until(() => configReads(harness) > 0, 'the first configuration read');
  });
  assert.ok(startedIn(timers.started, 'outputHolds.ts') || startedIn(timers.started, 'credentials.ts'), 'output waited, bounded');
  assert.deepEqual(timers.live, []);
});
