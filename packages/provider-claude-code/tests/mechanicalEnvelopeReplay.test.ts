// ------------------------------------------------------------------------------------------------
//                mechanicalEnvelopeReplay.test.ts - The CLI peer and the SDK double against the real SDK
// ------------------------------------------------------------------------------------------------
// Self-checks for the mechanical matrices (checklists 10 and 12). For every recording:
// 1. the installed Claude Agent SDK, reading the frames support/cliPeer.ts derives from the recording,
//    yields exactly the recorded messages and calls canUseTool and onElicitation with exactly the
//    recorded arguments, aborts what was aborted, and fails as the recording failed;
// 2. two replays of the real SDK through the provider agree with each other under the parity
//    comparison, so a parity failure is never replay noise;
// 3. the scripted SDK double publishes, through the provider, what the real SDK publishes.

import assert from 'node:assert/strict';
import test from 'node:test';

import { listClaudeCodeFixtures, loadClaudeCodeFixture } from '@agen-ai/provider-claude-code/testing';

import { peerFromRecording, recordedExit } from './support/cliPeer.js';
import { nativeStrings } from './support/parity.js';
import { outputParityFailures, parityFailures } from './support/compare.js';
import { producible, replayProgram } from './support/program.js';
import { REPLAY_BOUND_MS, replayFixture, replayPeer, timerFailures } from './support/replay.js';
import { runSdkDirect } from './support/sdkDirect.js';

const RECORDINGS = listClaudeCodeFixtures();

/** The installed SDK's own message for the way the peer ends; the recordings word their failures synthetically. */
function nativeFailure(message: unknown): string {
  const end = recordedExit(message);
  return 'kill' in end ? `Claude Code process terminated by signal ${end.kill}` : `Claude Code process exited with code ${end.exit}`;
}

for (const name of RECORDINGS) {
  test(`${name}: the real SDK reading the peer's frames yields the recording exactly`, { timeout: REPLAY_BOUND_MS }, async () => {
    const fixture = producible(loadClaudeCodeFixture(name));
    const run = await runSdkDirect(fixture);
    const events = fixture.events;
    const failure = events.find((event) => event.kind === 'error');
    assert.deepEqual(run.messages, events.filter((event) => event.kind === 'message').map((event) => event.message));
    const prompts = events.flatMap((event, at) => (event.kind === 'can_use_tool' ? [{ at, args: [event.toolName, event.input, event.options] }]
      : event.kind === 'elicitation' || event.kind === 'user_dialog' ? [{ at, args: [event.request, { requestId: event.requestId }] }] : []));
    assert.deepEqual(run.prompts, prompts);
    assert.deepEqual(run.aborted, events.filter((event) => event.kind === 'can_use_tool_abort').map((event) => event.index));
    if (failure?.phase === 'start') assert.ok(run.error, 'the launch failed');
    else assert.equal(run.error, failure ? nativeFailure(failure.message) : undefined);
  });

  test(`${name}: two real-SDK replays agree, and the scripted SDK double publishes what the real SDK publishes`, { timeout: REPLAY_BOUND_MS }, async () => {
    const fixture = producible(loadClaudeCodeFixture(name));
    const program = replayProgram(fixture);
    const recording = peerFromRecording(fixture);
    const { behavior } = recording;
    const [first, second, double] = await Promise.all([replayPeer(behavior, program), replayPeer(behavior, program), replayFixture(fixture)]);
    assert.deepEqual(timerFailures(name, { first, second, double }), []);
    const noop = { label: `${name} unmutated`, mutation: 'field' as const, terminal: false, source: 0, frame: second.written[0]?.slice(2) ?? '', natives: new Set<string>(), behavior };
    const natives = nativeStrings(recording);
    assert.deepEqual(parityFailures(noop, first, second, natives).filter((reason) => !reason.endsWith('never reached the SDK') || behavior.peer.steps.length > 0), []);
    assert.deepEqual(outputParityFailures(noop, first, double, natives), [], 'scripted and installed SDK output parity');
    assert.deepEqual(double.errors.map(String), first.errors.map(String), 'errors');
  });
}
