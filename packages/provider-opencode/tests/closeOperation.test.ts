// ------------------------------------------------------------------------------------------------
//                closeOperation.test.ts - Close ends a manual compaction in flight through its one teardown (item 4)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { readOpenCodeRecording } from '../src/testing/index.js';
import { runCut } from './support/cutPoints.js';

test('closing the session while OpenCode compacts ends the operation: its compaction item and OpenCode\'s usage are published first', { timeout: 60_000 },
  async () => {
    const events = readOpenCodeRecording('compaction');
    const started = events.findIndex((entry) => entry.event.type === 'session.compaction.started');
    const run = await runCut('compaction', events, started + 1, 'close', 10_000);
    const published = run.outputs.flatMap((output) => (output.kind === 'event'
      ? [`${output.event.type}${'status' in output.event.payload ? `:${String(output.event.payload.status)}` : ''}`] : []));
    assert.equal(run.applied, true);
    assert.deepEqual(published.filter((type) => type !== 'runtime.warning'), ['item.started:in_progress', 'item.completed:canceled', 'usage.observed']);
    assert.equal(run.error, 'AbortError: OpenCode work was aborted because the session closed (shutdown).');
  });
