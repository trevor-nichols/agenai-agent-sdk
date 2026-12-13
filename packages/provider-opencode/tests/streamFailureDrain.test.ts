// ------------------------------------------------------------------------------------------------
//                streamFailureDrain.test.ts - Complete frames survive every transport cut
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { assertFailureDiagnostics, observeFailedTurn, startupFrames, textFrames, withPausedFailureTurn,
  type SseFailure } from './support/failingSse.js';

const SILENCE_MS = 450;
const FRAGMENT = Buffer.from('data: {"unfinished":"unpublished trailing text');
const DELTAS = ['a', 'β', '🧭'];
const FRAMES = textFrames(DELTAS);
const kinds: readonly SseFailure[] = ['reset', 'read error', 'end of stream', 'silence'];

/** Every failure kind after each text frame and between reads, at each bound, with and without a trailing fragment; and silence held off by a full queue. */
const CASES: { readonly name: string; readonly run: () => Promise<void> }[] = [];
for (const kind of kinds) {
  for (const limit of [1, 2, 6, undefined]) {
    for (const fragment of [false, true]) {
      for (let through = 0; through <= FRAMES.length; through += 1) {
        CASES.push({ name: `${kind} after ${through} text frames, bound ${limit ?? 'default'}, fragment ${fragment}`, run: async () => {
          await withPausedFailureTurn(limit, async ({ wire, output, diagnostics }) => {
            await wire.write(Buffer.concat([startupFrames, ...FRAMES.slice(0, through), ...(fragment ? [FRAGMENT] : [])]));
            wire.fail(kind);
            assert.deepEqual(await observeFailedTurn(output), {
              text: DELTAS.slice(0, Math.max(0, through - 1)).join(''), items: through ? ['failed'] : [], outcomes: [],
            });
            await assertFailureDiagnostics(diagnostics, kind, fragment);
          }, kind === 'silence' ? SILENCE_MS : undefined);
        } });
      }

      CASES.push({ name: `${kind} between reads, bound ${limit ?? 'default'}, fragment ${fragment}`, run: async () => {
        await withPausedFailureTurn(limit, async ({ wire, output, diagnostics }) => {
          const lastFrame = FRAMES.at(-1)!;
          const split = lastFrame.indexOf(Buffer.from('🧭')) + 2;
          await wire.write(Buffer.concat([startupFrames, ...FRAMES.slice(0, -1), lastFrame.subarray(0, split)]));
          const observed = observeFailedTurn(output);
          await wire.write(lastFrame.subarray(split, -1));
          await wire.write(Buffer.concat([lastFrame.subarray(-1), ...(fragment ? [FRAGMENT] : [])]));
          await wire.nextRead();
          wire.fail(kind);
          assert.deepEqual(await observed, { text: 'aβ🧭', items: ['failed'], outcomes: [] });
          await assertFailureDiagnostics(diagnostics, kind, fragment);
        }, kind === 'silence' ? SILENCE_MS : undefined);
      } });
    }
  }
}

CASES.push({ name: 'a full ingress queue keeps the SSE read alive past the silence limit', run: async () => {
  await withPausedFailureTurn(1, async ({ wire, output, diagnostics }) => {
    await wire.write(Buffer.concat([startupFrames, ...FRAMES]));
    await delay(2 * SILENCE_MS);
    assert.equal(wire.canceled(), false);
    assert.deepEqual(diagnostics, []);
    wire.fail('end of stream');
    assert.deepEqual(await observeFailedTurn(output), { text: 'aβ🧭', items: ['failed'], outcomes: [] });
    await assertFailureDiagnostics(diagnostics, 'end of stream', false);
  }, SILENCE_MS);
} });

test('the failure matrix has 193 cases', () => assert.equal(CASES.length, 193));
for (const { name, run } of CASES) test(name, run);
