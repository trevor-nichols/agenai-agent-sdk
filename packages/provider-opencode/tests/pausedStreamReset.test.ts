// ------------------------------------------------------------------------------------------------
//                pausedStreamReset.test.ts - A reset drains the whole read through ingress
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';

import { assertFailureDiagnostics, observeFailedTurn, startupFrames, textFrames, withPausedFailureTurn } from './support/failingSse.js';

test('a reset at a six-frame ingress bound publishes all 13 deltas in the read', async () => {
  await withPausedFailureTurn(6, async ({ wire, output, diagnostics }) => {
    const expected = [...'abcdefghijklm'];
    await wire.write(startupFrames.subarray(0, -1));
    await wire.write(startupFrames.subarray(-1));
    await wire.write(Buffer.concat(textFrames(expected)));
    wire.fail('reset');
    await setImmediate();
    const seenWhilePaused = diagnostics.map(({ reasonCode }) => reasonCode);

    assert.deepEqual(await observeFailedTurn(output), { text: 'abcdefghijklm', items: ['failed'], outcomes: [] });
    assert.deepEqual(seenWhilePaused, []);
    await assertFailureDiagnostics(diagnostics, 'reset', false);
  });
});
