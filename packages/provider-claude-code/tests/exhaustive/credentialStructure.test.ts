// ------------------------------------------------------------------------------------------------
//                credentialStructure.test.ts - The guard rewrites text, never protocol values, every word in every recording
// ------------------------------------------------------------------------------------------------
// The full cross-product of tests/credentialStructure*.test.ts: every short credential equal to a substring of a kind, status,
// code or id prefix the provider emits, planted in every recording both declared and inherited (tests/support/protocolStructure.ts).
// The default lane takes one of the two learning routes per word by the word's place in the sorted list, which moves when the
// published text gains or loses a word; this lane runs both, so it keeps every cell any earlier list assigned.

import assert from 'node:assert/strict';
import test from 'node:test';

import { structureBaselines, structureFailures } from '../support/protocolStructure.js';
import { REPLAY_SUITE_MS } from '../support/replay.js';

test('short credentials equal to the provider\'s kinds, statuses, codes and id prefixes never alter a protocol value, declared or inherited, in every recording',
  { timeout: REPLAY_SUITE_MS }, async () => {
    const run = await structureBaselines();
    assert.ok(['tool', 'call', 'command', 'completed', 'claude_code_', 'dynamic_tool_call', 'command_execution'].every((word) => run.words.includes(word)), run.words.join(' '));
    const cells = run.names.flatMap((name) => run.words.flatMap((word) => [false, true].map((inherited) => ({ name, word, inherited }))));
    const failures = await structureFailures(run, cells);
    for (const failure of failures.slice(0, 30)) process.stdout.write(`STRUCTURE FAILURE ${failure}\n`);
    process.stdout.write(`${cells.length} planted cells: ${run.words.length} short credentials, ${run.names.length} recordings, both routes\n`);
    assert.deepEqual(failures, []);
  });
