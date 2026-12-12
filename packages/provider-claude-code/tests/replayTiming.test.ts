// ------------------------------------------------------------------------------------------------
//                replayTiming.test.ts - A replay's timers never pass for a difference (checklist 12)
// ------------------------------------------------------------------------------------------------
// One planted stream through the credential differential (support/credentialRuns.ts), with one run's
// reads of Claude's report, or its `claude` commands, answered late, as a saturated runner answers them.
// Held past the provider's own 3 s learning budget and 10 s command bound and the 4 s drive deadline the
// replays once used, but far within the replay's own timers, the three runs compare clean. A timer that
// does fire (set short here on purpose) is reported by the credential and parity comparisons as that
// timer in that run, and as nothing else.

import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { loadClaudeCodeFixture } from '@agen-ai/provider-claude-code/testing';

import { peerFromRecording } from './support/cliPeer.js';
import { outputParityFailures } from './support/compare.js';
import { credentialFailures } from './support/credentialCompare.js';
import { runPlanted, type PlantedCase } from './support/credentialRuns.js';
import { plantStream } from './support/plant.js';
import { producible, replayProgram } from './support/program.js';
import { REPLAY_BOUND_MS, replayFixture, type ReplayResult } from './support/replay.js';
import { credentialOf, CREDENTIAL_ROUTES } from './support/routes.js';

const recording = producible(loadClaudeCodeFixture('structured-output'));
const program = replayProgram(recording);
const route = CREDENTIAL_ROUTES[0]!;
const [credential, twin] = credentialOf(route);
const fixture = (value: string) => plantStream(recording, value, 'middle', 2);
const sampled = producible(loadClaudeCodeFixture('compact-resume-fork-compact'));

/** Claude's report reads answered `ms` late, each one counted in `held`. */
function lateReads(ms: number, held: string[] = []) {
  return (action: string) => {
    if (action !== 'getSettings') return undefined;
    held.push(action);
    return delay(ms);
  };
}

test('a run whose reads of Claude\'s report are held 5 s compares clean: neither the deadline nor the learning budget fires', {
  timeout: 3 * REPLAY_BOUND_MS }, async () => {
  const held: string[] = [];
  const entry: PlantedCase = { label: 'structured-output stream held 5 s', route, baseline: 'held', fixture,
    hooks: (run) => (run === 'ordinary' ? { holdReads: lateReads(5_000, held) } : {}) };
  assert.deepEqual(await runPlanted([entry], () => program), []);
  assert.ok(held.length >= 2, `the opening's read and the turn's read were both held (${held.length})`);
});

test('a run whose `claude` answers every short command 10.5 s late compares clean: past the provider\'s 10 s default, within the replay\'s', {
  timeout: 3 * REPLAY_BOUND_MS }, async () => {
  const entry: PlantedCase = { label: 'structured-output with late probes', route, baseline: 'late probes', fixture,
    hooks: (run) => (run === 'ordinary' ? { probeDelaySeconds: 10.5 } : {}) };
  assert.deepEqual(await runPlanted([entry], () => program), []);
});

test('a timer that fires is reported as that timer in that run, never as a difference', { timeout: 6 * REPLAY_BOUND_MS }, async () => {
  const options = route.options(credential);
  const clean: Readonly<Record<'planted' | 'ordinary' | 'baseline', ReplayResult>> = {
    planted: await replayFixture(fixture(credential), options, { program }),
    ordinary: await replayFixture(fixture(twin), options, { program }),
    baseline: await replayFixture(fixture(twin), {}, { program }),
  };
  const verdict = (runs: typeof clean) => credentialFailures('timed', { credential: [credential, twin], protectedValues: [credential], ...runs, callbacks: [] });
  assert.deepEqual(verdict(clean), []);
  const parity = { label: 'parity', mutation: 'field' as const, terminal: false, source: 0, frame: '', natives: new Set<string>(),
    behavior: peerFromRecording(recording).behavior };
  const fired = {
    'the drive deadline': await replayFixture(fixture(twin), options, { program, holdReads: lateReads(3_000), deadlineMs: 1_000 }),
    'the credential read budget': await replayFixture(fixture(twin), { ...options, limits: { credentialReadMs: 500 } }, { program, holdReads: lateReads(2_000) }),
    // A recording whose turns read Claude's context usage, the answer held past its bound.
    'the context usage bound': await replayFixture(sampled, { ...options, limits: { contextUsageReadMs: 200 } }, { program: replayProgram(sampled),
      holdReads: (action) => (action === 'contextUsage' ? new Promise<void>((resolve) => { setTimeout(resolve, 1_000); }) : undefined) }),
    'the probe bound': await replayFixture(fixture(twin), { ...options, limits: { probeTimeoutMs: 200 } }, { program, probeDelaySeconds: 1 }),
  };
  assert.equal((fired['the probe bound'].returned[0] as { status?: unknown }).status, 'missing_executable', 'the bound cut off `claude --version`');
  for (const [timer, result] of Object.entries(fired)) {
    for (const [run, name] of [['planted', 'planted'], ['ordinary', 'ordinary'], ['baseline', 'credential-free']] as const) {
      assert.deepEqual(verdict({ ...clean, [run]: result }), [`timed: ${timer} fired in the ${name} replay`]);
    }
    assert.deepEqual(outputParityFailures(parity, result, clean.ordinary, new Set()), [`parity: ${timer} fired in the unmutated replay`]);
    assert.deepEqual(outputParityFailures(parity, clean.ordinary, result, new Set()), [`parity: ${timer} fired in the mutated replay`]);
  }
});
