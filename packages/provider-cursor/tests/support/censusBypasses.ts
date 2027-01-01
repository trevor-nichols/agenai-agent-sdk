// ------------------------------------------------------------------------------------------------
//                censusBypasses.ts - Writes that bypass the sent-call primitive, for the census's own test
// ------------------------------------------------------------------------------------------------
// Review 44 C's shapes a static census must catch. The census compiles this file beside the
// provider's source; nothing runs it. Shapes no static census resolves (`as any`, a structural alias,
// a computed key through a cast, `Reflect`, `Object.values`) are the run-time census's.

import { setTimeout as schedule } from 'node:timers';
import { Agent, type SDKAgent } from '@cursor/sdk';
import { createCursorJoinedWrite } from '../../src/node/joinedWrite.js';
import type { CursorNative } from '../../src/node/native.js';
import type { CursorRun } from '../../src/node/options.js';

// A write inside the action whose promise the action neither returns nor awaits.
export function fireAndForget(native: CursorNative, owned: CursorRun) {
  return native.dispatch('cancel run', 'run.cancel', () => { void owned.cancel(); }, createCursorJoinedWrite());
}

// A closure the action stashes, called after the action has settled.
export function stashed(native: CursorNative, owned: CursorRun) {
  let later: (() => Promise<void>) | undefined;
  native.dispatch('cancel run', 'run.cancel', () => { later = () => owned.cancel(); return undefined; }, createCursorJoinedWrite());
  return later;
}

// A returned native promise still needs a real operation owner.
export function ownerMissing(native: CursorNative, owned: CursorRun) {
  // @ts-expect-error The census must reject the same missing owner at the write site.
  return native.dispatch('cancel run', 'run.cancel', () => owned.cancel());
}

// A member held through the right operand of `&&`, then called.
export function heldThroughAnd(owned: CursorRun, ready: boolean) {
  const cancel = ready && owned.cancel;
  return cancel ? cancel.call(owned) : undefined;
}

// Testing identity is safe, but comparing a call result still performs the write.
export function comparedCall(owned: CursorRun, expected: Promise<void>) {
  const cancel = owned.cancel;
  return owned.cancel === cancel && cancel.call(owned) !== expected;
}

// A member reached through a generic key, handed out.
export function genericKey<K extends 'cancel' | 'steer'>(owned: CursorRun, key: K) {
  return owned[key];
}

// The SDK's own agent type, and the SDK's own module.
export function sdkAgent(agent: SDKAgent) {
  return agent.reload();
}
export function realModule(options: Parameters<typeof Agent.create>[0]) {
  return Agent.create(options);
}

export function aliasedTimer() { return schedule(() => {}, 1); }

const scheduler = { later: schedule };
export function objectTimer() { return scheduler.later(() => {}, 1); }

const shorthandScheduler = { schedule };
export function shorthandTimer() { return shorthandScheduler.schedule(() => {}, 1); }
