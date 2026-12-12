// ------------------------------------------------------------------------------------------------
//                steerDeparture.test.ts - A steer caller that leaves after the write receives accepted, and Codex's answer is reported once, on both routes - Dependencies: publicLifecycleHarness
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';

import { parseAgentTurnId } from '@agen-ai/agent-protocol';

import { isCodexAppServerRequest } from '../src/node/protocol.js';
import { CODEX_RECORDED_RELEASES } from './support/codexReleases.js';
import { settleWithin } from './support/providerExecutionReader.js';
import { acknowledgeTurn, ENTRY_POINTS, lifecyclePeer, settle, startTurn } from './support/publicLifecycleHarness.js';

type After = 'close-stays' | 'close-leaves' | 'dispose';

/**
 * The steer caller leaves on its own after `turn/steer` is written, before any close or disposal. Codex answers it once
 * the provider signals its process, or never, so that its exit settles it.
 */
async function steerThenLeave(t: test.TestContext, api: (typeof ENTRY_POINTS)[number], release: string, after: After, answers: boolean) {
  const peer = await lifecyclePeer(t, api, release);
  const session = await peer.open();
  const turnStarted = Promise.withResolvers<void>();
  const steerHeld = Promise.withResolvers<void>();
  let fire: (() => void) | undefined;
  peer.state.hook = (message, native) => {
    if (!isCodexAppServerRequest(message)) return false;
    if (message.method === 'turn/start') { acknowledgeTurn(message, native); turnStarted.resolve(); return true; }
    if (message.method !== 'turn/steer') return false;
    const obey = native.ignoreShutdown();
    const child = native.process as unknown as { kill(signal?: NodeJS.Signals): boolean };
    const send = child.kill.bind(child);
    let done = false;
    fire = () => { if (done || !answers) return; done = true; native.push({ id: message.id, result: { turnId: 'turn-1' } }); };
    child.kill = (signal = 'SIGTERM') => { if (signal === 'SIGKILL') obey(); else void setImmediate().then(() => fire?.()); return send(signal); };
    steerHeld.resolve();
    return true;
  };
  const reading = settle((async () => { for await (const _ of startTurn(session).outputs) { /* reading */ } })());
  await settleWithin(turnStarted.promise, 'the turn/start write');
  await delay(20);
  assert.ok(session.steering.kind === 'supported');
  const caller = new AbortController();
  const steering = settle(session.steering.steerTurn({ turnId: parseAgentTurnId('review-turn'), parts: [{ type: 'text', text: 'Only the unit tests.' }], signal: caller.signal }));
  await settleWithin(steerHeld.promise, 'the turn/steer write');
  await delay(10);
  caller.abort();
  const left = await settleWithin(steering, 'the steer caller');
  await delay(10);
  let ended: Promise<unknown>;
  if (after === 'dispose') ended = settle(peer.dispose());
  else {
    const closeSignal = new AbortController();
    ended = settle(session.close({ reason: 'other', signal: closeSignal.signal }));
    if (after === 'close-leaves') { await delay(15); closeSignal.abort(); }
  }
  await delay(250);
  fire?.();
  await settleWithin(ended, 'the close or disposal');
  await settleWithin(reading, 'the reader');
  await delay(300);
  return { left: 'value' in left ? left.value : (left.error as Error).name, reports: peer.reports('turn/steer') };
}

for (const release of CODEX_RECORDED_RELEASES) for (const api of ENTRY_POINTS) for (const after of ['close-stays', 'close-leaves', 'dispose'] as const) {
  for (const answers of [true, false]) {
    const then = after === 'dispose' ? 'the disposal' : after === 'close-stays' ? 'a close whose caller stays' : 'a close whose caller leaves';
    test(`${release} ${api}: a steer caller leaves after the write, then ${then}; Codex ${answers ? 'answers' : 'exits unanswered'}: accepted, and one report`, { timeout: 15_000 }, async (t) => {
      assert.deepEqual(await steerThenLeave(t, api, release, after, answers), {
        left: { status: 'accepted' }, reports: [answers ? 'codex_call_answered_after_wait' : 'codex_call_unanswered_at_exit'],
      });
    });
  }
}
