// ------------------------------------------------------------------------------------------------
//                publicParity.test.ts - Additive Claude Code changes keep every published value (checklist 10)
// ------------------------------------------------------------------------------------------------
// Every recording is turned into Claude Code's own stdout stream (support/cliPeer.ts) and replayed
// through the installed Claude Agent SDK and the provider. Each mutation (support/parity.ts: an unknown
// value at every discovered enum and discriminator, an unknown member on every object and envelope, an
// unknown frame kind, system subtype and reverse request) must reach the SDK byte for byte and keep the
// public output, Claude's replies, approvals and order (support/compare.ts). A mutation of a frame the
// provider never causes Claude Code to write (a response to a read it does not make) is counted apart.
// tests/mechanicalEnvelopeReplay.test.ts checks the frame conversion and replay determinism.

import assert from 'node:assert/strict';
import test from 'node:test';

import { listClaudeCodeFixtures, loadClaudeCodeFixture } from '@agen-ai/provider-claude-code/testing';

import { peerFromRecording } from './support/cliPeer.js';
import { parityFailures, protocolGaps, reclassified } from './support/compare.js';
import { envelopeCases, nativeStrings, NEWER, type EnvelopeCase } from './support/parity.js';
import { replayProgram } from './support/program.js';
import { firedTimers, REPLAY_SUITE_MS, replayPeer, timerFailures } from './support/replay.js';
import { schemaContainers, schemaLiterals } from './support/schemaLiterals.js';

/** [replays reaching the SDK, unreachable replays, additive positions reaching the SDK] per recording. */
const EXPECTED_CASES: Readonly<Record<string, readonly [number, number, number]>> = {
  'bad-cwd': [0, 0, 0], 'compact-resume-fork': [68, 0, 62], 'compact-resume-fork-compact': [120, 0, 350],
  'compact-resume-fork-fork': [70, 0, 66], 'compact-resume-fork-resume': [70, 0, 66], config: [113, 5, 385], crash: [42, 3, 36],
  'image-turn': [84, 0, 78], interrupt: [143, 0, 156], 'invalid-key': [45, 0, 36], mcp: [192, 0, 325],
  'native-turn': [377, 0, 865], 'owner-executable': [104, 0, 121], 'plan-mode': [311, 0, 572], questions: [158, 0, 258],
  steering: [218, 0, 340], 'structured-output': [129, 0, 142], subagents: [461, 0, 758], 'user-dialog': [75, 0, 68], web: [214, 0, 390],
};

/**
 * One command name is replayed as an enum position too: the `config` catalog's `fixture-3ec7e611`, so a newer value in a
 * command row's name reaches the SDK. `SlashCommand.name` is a plain string in the SDK's types, so the schema offers none.
 */
const COMMAND_NAME = 'fixture-3ec7e611';
const schema = schemaLiterals();
const literals: ReadonlyMap<string, ReadonlySet<string>> = new Map([...schema, ['name', new Set([...(schema.get('name') ?? []), COMMAND_NAME])]]);
const containers = schemaContainers();

async function pool<T>(items: readonly T[], size: number, run: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(Array.from({ length: size }, async () => { while (next < items.length) await run(items[next++]!); }));
}

test('every SDK recording has a case count', () => {
  assert.deepEqual([...listClaudeCodeFixtures()].sort(), Object.keys(EXPECTED_CASES).sort());
});

for (const name of listClaudeCodeFixtures()) {
  test(`${name}: every mutation reaches the SDK and keeps the public output, approvals, order and Claude's replies`, { timeout: REPLAY_SUITE_MS }, async () => {
    const fixture = loadClaudeCodeFixture(name);
    const recording = peerFromRecording(fixture);
    const program = replayProgram(fixture);
    const baseline = await replayPeer(recording.behavior, program);
    assert.deepEqual(firedTimers(baseline), [], 'the unmutated replay settles every turn within its timers');
    const cases = envelopeCases(name, recording, literals, containers);
    const natives = nativeStrings(recording);
    const reachable = cases.filter((entry) => baseline.delivered.has(entry.source));
    const started = Date.now();
    const failures: string[] = [];
    const unstable: string[] = [];
    const gaps: string[] = [];
    const timers: string[] = [];
    // A timer that fired is a timing failure whether or not a second replay repeats it, never a difference to retry.
    const attempt = async (entry: EnvelopeCase) => {
      const mutated = await replayPeer(entry.behavior, program);
      const fired = timerFailures(entry.label, { mutated });
      if (fired.length > 0) { timers.push(...fired); return []; }
      gaps.push(...protocolGaps(entry, baseline, mutated));
      return parityFailures(entry, baseline, mutated, natives);
    };
    await pool(reachable, 8, async (entry: EnvelopeCase) => {
      const first = await attempt(entry);
      if (first.length === 0) return;
      // A failure counts when a second replay reproduces it; one that does not is reported as unstable.
      const again = new Set(await attempt(entry));
      failures.push(...first.filter((reason) => again.has(reason)));
      unstable.push(...first.filter((reason) => !again.has(reason)));
    });
    process.stdout.write(`${name}: ${reachable.length} cases (${cases.length - reachable.length} unreachable) in ${Date.now() - started} ms\n`);
    for (const failure of timers.sort()) process.stdout.write(`PARITY TIMER ${failure}\n`);
    for (const failure of failures.sort()) process.stdout.write(`PARITY FAILURE ${failure}\n`);
    for (const failure of unstable.sort()) process.stdout.write(`PARITY UNSTABLE ${failure}\n`);
    for (const gap of [...new Set(gaps)].sort()) process.stdout.write(`PARITY PROTOCOL GAP ${gap}\n`);
    const additive = reachable.reduce((total, entry) => total + (entry.additiveMembers ?? 0), 0);
    assert.deepEqual([reachable.length, cases.length - reachable.length, additive], EXPECTED_CASES[name], `${name} case count`);
    assert.deepEqual([...timers, ...failures.sort()], []);
  });
}

test('an additive member on a form\'s outer schema reclassifies no field, so every answer is still compared', () => {
  const frame = (schema: Record<string, unknown>) => ({ frame: JSON.stringify({ type: 'control_request', request: { subtype: 'elicitation',
    requested_schema: { type: 'object', properties: { name: { type: 'string' }, mode: { type: 'string', enum: ['a', 'b'] } }, ...schema } } }) });
  assert.deepEqual([...reclassified(frame({ kind: `field${NEWER}` })) as Set<string>], [], 'an additive member changes nothing');
  assert.equal(reclassified(frame({ type: `object${NEWER}` })), 'all', 'a changed value around the fields changes them all');
});
