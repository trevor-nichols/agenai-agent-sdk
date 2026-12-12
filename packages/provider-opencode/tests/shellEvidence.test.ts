// ------------------------------------------------------------------------------------------------
//                shellEvidence.test.ts - A command's shell directory and exit stay on its item through the teardown (items 4 and 8)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { readOpenCodeRecording } from '../src/testing/index.js';
import { runCut, type Exit } from './support/cutPoints.js';

const events = readOpenCodeRecording('native-turn');
const index = (type: string) => events.findIndex((entry) => entry.event.type === type);

/** The shell command's item as it ended. */
async function commandAtTheEnd(cut: number, exit: Exit) {
  const run = await runCut('native-turn', events, cut, exit, 20_000);
  const ends = run.outputs.flatMap((output) => (output.kind === 'event' && output.event.type === 'item.completed'
    && output.event.payload.itemKind === 'command_execution' ? [output.event.payload] : []));
  assert.equal(ends.length, 1);
  return { status: ends[0]!.status, details: ends[0]!.itemKind === 'command_execution' ? ends[0]!.details : undefined };
}

test('OpenCode crashing after its shell exited ends the command with the directory and exit OpenCode reported, never as a success', { timeout: 60_000 },
  async () => {
    assert.deepEqual(await commandAtTheEnd(index('shell.exited'), 'crash'),
      { status: 'failed', details: { commandSummary: 'ls -la src', workingPath: '.', exitCode: 0, durationMs: 6 } });
  });

test('the turn ending while the command runs ends it with the directory its shell reported, and no exit', { timeout: 60_000 }, async () => {
  assert.deepEqual(await commandAtTheEnd(index('session.tool.progress'), 'turn end'),
    { status: 'failed', details: { commandSummary: 'ls -la src', workingPath: '.' } });
});
