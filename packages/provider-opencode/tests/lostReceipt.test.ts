// ------------------------------------------------------------------------------------------------
//                lostReceipt.test.ts - A plan turn whose prompt OpenCode runs, its receipt lost: settled before plan mode goes back (item 7, review 23)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { createOpenCodeAttachHarness } from './support/attachHarness.js';
import { createOpenCodeHarness, openCodeSyntheticTurn, openCodeTurn, OPENCODE_TEST_SESSION } from './support/harness.js';

const sessions = { [OPENCODE_TEST_SESSION]: { id: OPENCODE_TEST_SESSION, agent: 'build' } };
/** OpenCode runs the plan turn until it is interrupted. */
const running = [[...openCodeSyntheticTurn([], 'msg_r23_lost').slice(0, -1),
  { gate: 'interrupt', event: { type: 'session.execution.interrupted', data: { sessionID: OPENCODE_TEST_SESSION } } }]] as const;
const order = (requests: readonly Readonly<Record<string, any>>[]) => requests
  .filter((entry) => (entry.kind === 'request' && entry.method === 'POST' && /\/(agent|interrupt|prompt)$/u.test(String(entry.path))) || entry.kind === 'launch')
  .map((entry) => (entry.kind === 'launch' ? 'launch' : String(entry.path).endsWith('/interrupt') ? 'interrupt' : String(entry.path).endsWith('/prompt') ? 'prompt' : entry.body?.agent));

/** OpenCode receives and answers the prompt; the answer never reaches the provider. */
const lostReceipt: typeof globalThis.fetch = async (input, init) => {
  const response = await globalThis.fetch(input, init);
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.pathname.endsWith('/prompt') && (init?.method ?? (input instanceof Request ? input.method : 'GET')) === 'POST') {
    await response.text();
    throw new TypeError('fetch failed');
  }
  return response;
};

for (const [kind, create] of [
  ['attached', () => createOpenCodeAttachHarness({ sessions, events: running as never }, { options: { fetch: lostReceipt } })],
  ['spawned', () => createOpenCodeHarness({ sessions, events: running as never, persistReplay: true }, { options: { fetch: lostReceipt } })],
] as const) {
  test(`review 23: a ${kind} plan turn whose prompt OpenCode runs, its receipt lost, keeps plan mode until OpenCode stopped the turn`,
    { timeout: 30_000 }, async () => {
      const harness = await create();
      try {
        const session = await harness.resumeSession();
        const command = openCodeTurn('Plan it', '1', 'plan');
        const outputs = session.startTurn(command).outputs[Symbol.asyncIterator]();
        const first = await outputs.next();
        assert.equal(first.value?.event?.type, 'turn.started');
        assert.equal(order(harness.requests()).includes('build'), false);
        assert.ok(session.interruption.kind === 'supported');
        await session.interruption.interruptTurn({ turnId: command.turnId, reason: 'user_requested' });
        while (!(await outputs.next()).done) { /* consume the interrupted execution */ }
        await session.close({ reason: 'idle' });
        const seen = order(harness.requests());
        const build = seen.indexOf('build');
        const stopped = seen.indexOf('interrupt');
        assert.ok(build > 0 && stopped > 0 && stopped < build, `OpenCode received: ${JSON.stringify(seen)}`);
      } finally {
        await harness.dispose();
      }
    });
}

/** OpenCode receives and answers the prompt at once; its answer is slow to come back, and the member cancels meanwhile. */
const slowReceipt: typeof globalThis.fetch = async (input, init) => {
  const response = await globalThis.fetch(input, init);
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.pathname.endsWith('/prompt') && init?.method === 'POST') {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, 2_000);
      init.signal?.addEventListener('abort', () => { clearTimeout(timer); reject(init.signal!.reason); }, { once: true });
    });
  }
  return response;
};

test('review 23: a plan turn the member cancels while OpenCode has its prompt but the receipt is on its way keeps plan mode until the turn stopped',
  { timeout: 30_000 }, async () => {
    const harness = await createOpenCodeAttachHarness({ sessions, events: running as never }, { options: { fetch: slowReceipt } });
    try {
      const session = await harness.resumeSession();
      const cancel = new AbortController();
      const outputs = session.startTurn({ ...openCodeTurn('Plan it', '1', 'plan'), signal: cancel.signal }).outputs;
      const draining = (async () => { for await (const _ of outputs) { /* each output */ } })().catch(() => undefined);
      while (!order(harness.requests()).includes('prompt')) await new Promise((resolve) => setTimeout(resolve, 10));
      await new Promise((resolve) => setTimeout(resolve, 100));
      cancel.abort();
      await draining;
      await session.close({ reason: 'idle' });
      const seen = order(harness.requests());
      assert.ok(seen.indexOf('interrupt') > 0 && seen.indexOf('interrupt') < seen.indexOf('build'), `OpenCode received: ${JSON.stringify(seen)}`);
    } finally {
      await harness.dispose();
    }
  });
