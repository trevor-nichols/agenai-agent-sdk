// ------------------------------------------------------------------------------------------------
//                disposalConcurrency.test.ts - Disposal starts every owed stop, join and receipt at once, never one after another (item 7, Codex's review 39 A)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { createOpenCodeHarness, until } from './support/harness.js';
import { settle } from './support/interruptibleTurn.js';
import { RECORDED, SESSION_PATH, selection } from './support/lifecycleScene.js';
import { alive } from './support/processes.js';

const nativeFetch = globalThis.fetch;

test('a probe\'s OpenCode no session holds, its stop failed earlier, is stopped again by disposal while a session\'s close is still paused', { timeout: 30_000 }, async () => {
  const originalKill = process.kill;
  const failed = Promise.withResolvers<void>();
  const [paused, resume] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  let [holding, armed] = [false, true];
  /** Per process group: how many stops it was sent; the first of a group signalled while `armed` is not taken. */
  const stops = new Map<number, number>();
  const refused = new Set<number>();
  const harness = await createOpenCodeHarness(RECORDED as never, { native: true, options: {
    limits: { serverStartTimeoutMs: 500, terminationGraceMs: 100 }, spawn,
    onDiagnostic(entry) { if (entry.reasonCode === 'opencode_process_termination_failed') failed.resolve(); },
    async fetch(url, init) {
      // The session's restore at close, held: its close stays paused until the test lets it go.
      if (holding && init?.method === 'POST' && new URL(String(url)).pathname === `${SESSION_PATH}/agent`) {
        holding = false;
        paused.resolve();
        await resume.promise;
      }
      return nativeFetch(url, init);
    },
  } });
  process.kill = ((target: number, signal?: NodeJS.Signals) => {
    if (target < 0 && signal === 'SIGTERM') {
      stops.set(-target, (stops.get(-target) ?? 0) + 1);
      if (armed && stops.get(-target) === 1) refused.add(-target);
    }
    if (target < 0 && refused.has(-target) && stops.get(-target) === 1) return true;
    return originalKill(target, signal);
  }) as typeof process.kill;
  const probe = () => harness.requests().find((entry) => entry.kind === 'launch')?.pid as number;
  try {
    // No session yet: the configuration is read through a probe of its own, whose stop OpenCode does not take.
    await harness.instance.configuration!.listConfiguration();
    await failed.promise;
    armed = false;
    assert.equal(alive(probe()), true, 'the probe\'s OpenCode survived its failed stop');
    const session = await harness.resumeSession();
    assert.equal((await selection(session, 'agent', 'triage')).status, 'completed');
    holding = true;
    const disposal = settle(harness.instance.dispose());
    await paused.promise;
    await until(() => !alive(probe()), 'disposal to stop the probe\'s OpenCode again while the session\'s close is paused', 300);
    assert.equal(await Promise.race([disposal, delay(0, 'pending')]), 'pending', 'the session\'s close is still paused');
    resume.resolve();
    assert.deepEqual({ disposal: await disposal, stops: stops.get(probe()) }, { disposal: 'closed', stops: 2 });
  } finally {
    resume.resolve();
    process.kill = originalKill;
    const pid = probe();
    if (pid && alive(pid)) originalKill(pid, 'SIGKILL');
    await harness.dispose().catch(() => undefined);
  }
});
