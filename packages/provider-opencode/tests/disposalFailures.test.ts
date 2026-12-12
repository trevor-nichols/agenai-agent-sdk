// ------------------------------------------------------------------------------------------------
//                disposalFailures.test.ts - A close failing at once fails the instance's disposal, which disposing again completes (item 7: the cleanup joins its closes)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { createOpenCodeAttachHarness } from './support/attachHarness.js';
import { interruptible, started } from './support/interruptibleTurn.js';
import { RECORDED, SESSION_PATH } from './support/lifecycleScene.js';

const nativeFetch = globalThis.fetch;

/** Every reason a failure carries, through its causes, an aggregate's errors and a cleanup scope's failures. */
function reasons(error: unknown): string[] {
  if (!(error instanceof Error)) return [];
  const own = (error as { reasonCode?: string }).reasonCode ?? error.message;
  const nested = [error.cause, ...(error instanceof AggregateError ? error.errors : []), ...((error as { failures?: unknown[] }).failures ?? [])]
    .filter((value) => value !== error);
  return [own, ...nested.flatMap(reasons)];
}

test('round 39, ruling 1: a close OpenCode refuses at once fails the instance\'s disposal, carrying why; disposing again closes it', { timeout: 20_000 }, async () => {
  let refusing = true;
  const interrupts: number[] = [];
  const harness = await createOpenCodeAttachHarness({ ...RECORDED, events: interruptible('msg_round39_refused') } as never, { options: {
    limits: { serverStartTimeoutMs: 1_250, requestTimeoutMs: 2_400 },
    async fetch(url, init) {
      if (init?.method !== 'POST' || new URL(String(url)).pathname !== `${SESSION_PATH}/interrupt`) return nativeFetch(url, init);
      const answer = refusing ? new Response(JSON.stringify({ error: 'conflict' }), { status: 409, headers: { 'content-type': 'application/json' } })
        : await nativeFetch(url, init);
      interrupts.push(answer.status);
      return answer;
    },
  } });
  let outputs: AsyncIterator<unknown> | undefined;
  try {
    const session = await harness.resumeSession();
    outputs = await started(session as never, 'Wait for interruption');
    const failure = await Promise.resolve(harness.instance.dispose()).then(() => undefined, (error: unknown) => error);
    const carried = reasons(failure);
    assert.deepEqual({ first: carried[0], interrupt: carried.includes('opencode_interrupt_unconfirmed') },
      { first: 'opencode_instance_cleanup_failed', interrupt: true }, JSON.stringify(carried));
    refusing = false;
    await harness.instance.dispose();
    assert.deepEqual({ refused: interrupts[0], accepted: interrupts.at(-1) !== 409 && interrupts.at(-1)! < 300 }, { refused: 409, accepted: true }, JSON.stringify(interrupts));
  } finally {
    refusing = false;
    await Promise.resolve(outputs?.return?.()).catch(() => undefined);
    await harness.dispose();
  }
});
