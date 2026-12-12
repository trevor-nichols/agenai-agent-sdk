// ------------------------------------------------------------------------------------------------
//                ingressNotice.test.ts - A notice ahead of queued output reaches the reader attached, never the next (review 21)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { createOpenCodeIngressQueue } from '../src/node/ingressQueue.js';

/** The reader's next item, or `undefined` once 200 ms pass without one (a ref'd timer keeps the test alive while it waits). */
async function within(reader: { next: (signal?: AbortSignal) => Promise<string> }): Promise<string | undefined> {
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), 200);
  try {
    return await reader.next(deadline.signal).catch(() => undefined);
  } finally {
    clearTimeout(timer);
  }
}

test('review 21: a notice reaches the selective reader attached, past an entry it skipped and left for the next reader, and the next reader '
  + 'gets that entry first; with no reader attached, the next reader gets the notice first', async () => {
  const queue = createOpenCodeIngressQueue<string>({ maximumItems: 16 });
  queue.write(() => 'next-turn-output');
  queue.write(() => 'compaction-output');
  const compaction = queue.attach((value) => value !== 'next-turn-output');
  assert.equal(await within(compaction), 'compaction-output');
  queue.notifyAhead(() => 'notice');
  assert.equal(await within(compaction), 'notice');
  compaction.detach();
  const turn = queue.attach();
  assert.equal(await within(turn), 'next-turn-output');
  turn.detach();
  queue.write(() => 'later-output');
  queue.notifyAhead(() => 'between-turns-notice');
  const later = queue.attach();
  assert.equal(await within(later), 'between-turns-notice');
  assert.equal(await within(later), 'later-output');
});
