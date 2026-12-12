// ------------------------------------------------------------------------------------------------
//                cutPointTests.ts - One test per recording: every cut point by every exit, with its counts - Node test support
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { availableParallelism } from 'node:os';
import test from 'node:test';

import { readOpenCodeRecording, type OpenCodeRecording } from '../../src/testing/index.js';
import { cutProblems, type CutFacts } from './cutOracle.js';
import { EXITS, runCut } from './cutPoints.js';

/**
 * A recording's cut points times the exit kinds, the runs whose application exit landed mid-turn, and the text channels and
 * commands the runs compared. Items are checked, not counted: whether a request's subject item is published races the
 * application's answer against the exit.
 */
export type CutCounts = Readonly<{ runs: number; applied: number } & Omit<CutFacts, 'items'>>;

const POOL = Math.max(2, Math.min(6, availableParallelism() - 1));

export async function pooled<T, R>(inputs: readonly T[], work: (input: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(inputs.length);
  let next = 0;
  await Promise.all(Array.from({ length: POOL }, async () => {
    for (let index = next++; index < inputs.length; index = next++) results[index] = await work(inputs[index]!);
  }));
  return results;
}

export function testCutPoints(counts: Readonly<Partial<Record<OpenCodeRecording, CutCounts>>>): void {
  for (const name of Object.keys(counts) as OpenCodeRecording[]) {
    test(`${name}: cut after each native event and ended by a crash, a cancel, an interrupt, a close or the turn's end, every channel publishes `
      + 'the text OpenCode sent up to the cut, every item ends carrying the details OpenCode reported, and none stays open', { timeout: 900_000 }, async () => {
      const events = readOpenCodeRecording(name);
      const cases = events.flatMap((_, cut) => EXITS.map((exit) => ({ cut, exit })));
      const results = await pooled(cases, async ({ cut, exit }) => {
        const run = await runCut(name, events, cut, exit);
        return { applied: run.applied, ...cutProblems(events, cut, run, `${name} cut after #${cut} (${events[cut]!.event.type}) by ${exit}${run.error ? ` (${run.error})` : ''}`) };
      });
      const problems = results.flatMap((result) => result.problems);
      assert.deepEqual(problems.slice(0, 20), [], `${problems.length} problems`);
      const sum = (key: keyof CutFacts) => results.reduce((total, result) => total + result.facts[key], 0);
      assert.deepEqual({ runs: cases.length, applied: results.filter((result) => result.applied).length, channels: sum('channels'),
        commands: sum('commands') }, counts[name]);
    });
  }
}
