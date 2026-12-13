// ------------------------------------------------------------------------------------------------
//                replayModeReports.test.ts - The test doubles report a mode a permission reply sets, as Claude Code does
// ------------------------------------------------------------------------------------------------
// Claude Code 2.1.328 reports every change of its mode in a `system/status` frame, a permission reply's
// `setMode` update included (its app-state observer calls `notifyPermissionModeChanged`). A replay whose
// fixed answer takes a `setMode` suggestion the recording declined must get that report from the double,
// or the provider waits out its grace for it at close: each such replay took ten seconds, and a
// credential replay shard of thousands of them never finished.

import assert from 'node:assert/strict';
import test from 'node:test';

import { loadClaudeCodeFixture } from '@agen-ai/provider-claude-code/testing';

import { peerFromRecording } from './support/cliPeer.js';
import { producible, replayProgram } from './support/program.js';
import { replayFixture, replayPeer } from './support/replay.js';

/** Well inside the provider's ten-second mode grace. */
const PROMPT_MS = 5_000;
const statusModes = (written: readonly string[]) => written.flatMap((entry) => {
  const frame = JSON.parse(entry.slice(entry.indexOf(' ') + 1)) as { type?: string; subtype?: string; permissionMode?: string };
  return frame.type === 'system' && frame.subtype === 'status' && frame.permissionMode ? [frame.permissionMode] : [];
});

for (const name of ['plan-mode', 'steering', 'interrupt']) {
  test(`${name}: a reply taking Claude's setMode suggestion is reported by the scripted SDK, so the replay never waits out the grace`, { timeout: 30_000 }, async () => {
    const fixture = producible(loadClaudeCodeFixture(name));
    const started = Date.now();
    const replay = await replayFixture(fixture, {}, { program: replayProgram(fixture) });
    assert.deepEqual(replay.errors, []);
    assert.ok(Date.now() - started < PROMPT_MS, `${name} took ${Date.now() - started} ms`);
  });
}

test('plan-mode: the scripted peer reports a mode a permission reply sets, so the peer replay never waits out the grace', { timeout: 30_000 }, async () => {
  const fixture = producible(loadClaudeCodeFixture('plan-mode'));
  const { behavior } = peerFromRecording(fixture);
  const started = Date.now();
  const replay = await replayPeer(behavior, replayProgram(fixture));
  assert.deepEqual(replay.errors, []);
  assert.ok(Date.now() - started < PROMPT_MS, `plan-mode took ${Date.now() - started} ms`);
  assert.ok(statusModes(replay.written).includes('acceptEdits'), 'the reply\'s setMode was reported');
});
