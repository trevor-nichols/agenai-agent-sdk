// ------------------------------------------------------------------------------------------------
//                mechanicalCredentialProbes.test.ts - Planting in probes, sign-in status and cut streams (checklist 6)
// ------------------------------------------------------------------------------------------------
// The same differential verdict as tests/credentialReplay.test.ts (support/credentialCompare.ts):
// - probes: Claude Code's --version, --help and auth help text and every value and key of its auth
//   status document, answered by the `claude` the driver probes, read through the public readiness and
//   authentication ports; every position at every location with the routes taken in turn, and every
//   route x location on the version text;
// - cut streams: a credential split over two delta frames whose stream ends after the first chunk,
//   because Claude Code is killed or because the stream holds until the session closes; the held tail
//   must still be published. A close is driven on the provider's own session (the validating runtime
//   stops a closing turn before the provider's close runs, a recorded runtime gap) as the scripted SDK
//   reaches the held stop, never on a timer. Every route x cut on native-turn, and every cut on every
//   recording that streams text with the routes taken in turn.

import assert from 'node:assert/strict';
import test from 'node:test';

import { listClaudeCodeFixtures, loadClaudeCodeFixture, type ClaudeCodeSdkFixture } from '@agen-ai/provider-claude-code/testing';

import { runPlanted, type PlantedCase } from './support/credentialRuns.js';
import type { DriveActions } from './support/drive.js';
import { cutStream, probePositions, streamIndex } from './support/plant.js';
import { producible, replayProgram } from './support/program.js';
import { REPLAY_SUITE_MS } from './support/replay.js';
import { CREDENTIAL, CREDENTIAL_ROUTES, LOCATIONS, ORDINARY } from './support/routes.js';

const routes = CREDENTIAL_ROUTES;
const CUTS = ['crash', 'close'] as const;
const prefixes = [CREDENTIAL.slice(0, Math.ceil(CREDENTIAL.length / 2)), ORDINARY.slice(0, Math.ceil(ORDINARY.length / 2))] as const;

/** Closes the running turn's session as the scripted SDK reaches the stop the cut holds until close. */
function closeAtHeldStop(fixture: ClaudeCodeSdkFixture): PlantedCase['hooks'] {
  const stop = cutStream(fixture, ORDINARY, 'close').events.findIndex((event) => event.kind === 'client' && event.action === 'stopTask:held-until-close');
  return () => {
    let actions: DriveActions | undefined;
    return { turnActions: (driven) => { actions = driven; }, onDelivered: (index) => { if (index === stop) actions?.close(); } };
  };
}

function report(name: string, count: number, failures: readonly string[], started: number): void {
  process.stdout.write(`${name}: ${count} cases in ${Date.now() - started} ms\n`);
  for (const failure of failures) process.stdout.write(`CREDENTIAL FAILURE ${failure}\n`);
}

test('probe output and the sign-in status are replaced in every returned value and change nothing else', { timeout: REPLAY_SUITE_MS }, async () => {
  const carrier = producible(loadClaudeCodeFixture('invalid-key'));
  const program = replayProgram(carrier);
  const probes = probePositions();
  const sweep: PlantedCase[] = probes.flatMap((position, index) => LOCATIONS.map((location, offset) => {
    const route = routes[(index * LOCATIONS.length + offset) % routes.length]!;
    return { label: `${position.label} at ${location} [${route.name}]`, route, baseline: `${position.label}@${location}`,
      fixture: () => carrier, probes: (value: string) => position.plant(value, location) };
  }));
  const version = probes[0]!;
  const cross: PlantedCase[] = routes.flatMap((route) => LOCATIONS.map((location) => ({
    label: `${version.label} at ${location} [${route.name}] (cross)`, route, baseline: `${version.label}@${location}`,
    fixture: () => carrier, probes: (value: string) => version.plant(value, location),
  })));
  const started = Date.now();
  const failures = await runPlanted([...sweep, ...cross], () => program);
  report('probes', sweep.length + cross.length, failures, started);
  assert.deepEqual([probes.length, sweep.length, cross.length], [27, 81, routes.length * LOCATIONS.length]);
  assert.deepEqual(failures, []);
});

test('a stream cut by a crash or a close still publishes its held tail, and the credential is never published', { timeout: REPLAY_SUITE_MS }, async () => {
  const recordings = listClaudeCodeFixtures().map((name) => [name, producible(loadClaudeCodeFixture(name))] as const)
    .filter(([, fixture]) => streamIndex(fixture) >= 0);
  const cases = (name: string, fixture: ReturnType<typeof producible>, cut: (typeof CUTS)[number], route: (typeof routes)[number]): PlantedCase => ({
    label: `${name} stream cut by ${cut} [${route.name}]`, route, baseline: `${name}@${cut}`, prefixes,
    fixture: (value: string) => cutStream(fixture, value, cut), ...(cut === 'close' ? { direct: true, hooks: closeAtHeldStop(fixture) } : {}),
  });
  const native = recordings.find(([name]) => name === 'native-turn')!;
  const cross = routes.flatMap((route) => CUTS.map((cut) => cases(native[0], native[1], cut, route)));
  const each = recordings.flatMap(([name, fixture], index) => CUTS.map((cut, offset) => cases(name, fixture, cut, routes[(index * CUTS.length + offset) % routes.length]!)));
  const programs = new Map(recordings.map(([name, fixture]) => [name, fixture]));
  const started = Date.now();
  const failures = await runPlanted([...cross, ...each], (entry) => {
    const name = entry.label.split(' ')[0]!;
    return replayProgram(cutStream(programs.get(name)!, ORDINARY, entry.label.includes('by crash') ? 'crash' : 'close'));
  });
  report('cut streams', cross.length + each.length, failures, started);
  assert.deepEqual([recordings.length, cross.length, each.length], [18, routes.length * CUTS.length, 36]);
  assert.deepEqual(failures, []);
});
