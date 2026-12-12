// ------------------------------------------------------------------------------------------------
//                streamedToolInput.test.ts - A tool item opens as Claude streams it, so a cut keeps it (checklist 4)
// ------------------------------------------------------------------------------------------------
// Under the parent's ruling, confirmed by review 6 A: every native detail received by a cut is on its item. A tool call's item
// opens at its stream block's start, and a cut before the full assistant frame reports it failed with the input received.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { launched, run } from './support/planPeer.js';
import { openRealPeer, PEER_SESSION } from './support/realPeer.js';

test('cutting a recorded tool-input stream after its first nonempty delta keeps its item, failed, with the input received', { timeout: 30_000 }, async (t) => {
  // ToolSearch's item shows nothing of its input; Bash's shows its command, so its cut item carries the partial command received.
  for (const [name, shown] of [['mcp', undefined], ['native-turn', 'echo spike-']] as const) {
    const recording = JSON.parse(readFileSync(`fixtures/claude-code-2.1.328/sdk/${name}.json`, 'utf8')) as { events: { message?: unknown }[] };
    const frames = recording.events.map((event) => event.message as { type?: string; event?: { delta?: { type?: string; partial_json?: string } } })
      .filter((frame) => frame?.type === 'stream_event');
    const cut = frames.findIndex((frame) => frame.event?.delta?.type === 'input_json_delta' && frame.event.delta.partial_json);
    assert.ok(cut >= 0);
    const peer = await openRealPeer(t, { responses: { initialize: [launched('default')] }, steps: [
      { awaitUser: 'prompt-1' }, ...frames.slice(0, cut + 1).map((frame) => ({ write: { ...frame, session_id: PEER_SESSION } })),
      { kill: 'SIGKILL' },
    ] }, {}, true);
    const opened = await peer.session();
    const events = await run(opened, `turn-partial-${name}`, 'default');
    const item = events.filter((event) => (event.payload as { itemId?: string }).itemId === 'claude-tool:toolu_fake0001');
    const ended = item.find((event) => event.type === 'item.completed');
    assert.equal((ended?.payload as { status?: string } | undefined)?.status, 'failed', `${name}: the recorded tool start and its partial input disappeared`);
    if (shown) assert.ok(item.some((event) => JSON.stringify(event.payload).includes(shown)), `${name}: the item shows the input received before the cut`);
  }
});
