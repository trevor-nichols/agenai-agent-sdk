// ------------------------------------------------------------------------------------------------
//                loginCancelReceipt.test.ts - A login cancel's own receipt beside the attempt's one outcome, on both routes (D46, D47, review 42 A)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import type { AgentAuthenticationFlow } from '@agen-ai/agent-protocol';
import { resolveAgentAuthenticationInteraction, type AgentProviderOutput } from '@agen-ai/agent-runtime';

import { OPENCODE_SIGN_IN_LIMITS as LIMITS, openCodeAuthentication as port, openCodeSignIn as signIn,
  recordedIntegrations as integrations } from './support/signInRoutes.js';

type Caller = 'first' | 'second';

const LATE = 'opencode_write_settled_unawaited';
const METHOD_ID = 'openai:chatgpt-browser';
const FLOWS: readonly (readonly [AgentAuthenticationFlow, string])[] = [['device_code', 'opencode:device'], ['browser', METHOD_ID]];
/** Which of two joined cancel callers leave, in order, while OpenCode's answer to the first one's DELETE is held. */
const LEAVING: readonly (readonly Caller[])[] = [[], ['first'], ['second'], ['first', 'second'], ['second', 'first']];

const status = (row: IteratorResult<AgentProviderOutput>) => (row.value?.kind === 'authentication' ? row.value.progress.status : undefined);
const promptly = <T>(work: Promise<T>) => Promise.race([work, delay(280, 'pending' as const, { ref: false })]);
const cancels = (requests: readonly Readonly<Record<string, any>>[]) =>
  requests.filter((row) => row.kind === 'request' && row.method === 'DELETE' && row.path.includes('/connect/oauth/')).length;

/** OpenCode's answer to the first cancel, held from the provider; `lost` then drops it, as a reset after OpenCode answered. */
function heldCancel(lost: boolean) {
  const entered = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  let armed = true;
  const fetch: typeof globalThis.fetch = async (url, init) => {
    const answer = await globalThis.fetch(url, init);
    if (!armed || init?.method !== 'DELETE' || !new URL(String(url)).pathname.includes('/connect/oauth/')) return answer;
    armed = false;
    entered.resolve();
    await released.promise;
    if (!lost) return answer;
    await answer.arrayBuffer();
    throw new TypeError('The connection closed after OpenCode answered.');
  };
  return { fetch, entered: entered.promise, release: () => released.resolve() };
}

for (const raw of [false, true]) {
  const route = raw ? 'raw' : 'registry';
  for (const mode of ['attached', 'spawned'] as const) {
    // The runtime's `authentication_flow` check, which its conformance runs only through the registry.
    for (const [flow, methodId] of FLOWS) {
      test(`${route} ${mode} ${flow}: a waiting cancel caller receives OpenCode's confirmed cancel, and the attempt ends at most once canceled`
        + ', reported once as its reader leaves unread', async () => {
        const late: unknown[] = [];
        const harness = await signIn(mode, raw, { events: ['native-turn'], integrations: integrations(),
          oauth: { [methodId]: { polls: 100, outcome: 'complete' } } },
        { limits: LIMITS, onDiagnostic(entry) { if (entry.reasonCode === LATE) late.push(entry.operation); } });
        const auth = port(harness.instance);
        const attemptId = `login:test-value-0000-${flow}`;
        const controller = new AbortController();
        const reader = auth.start({ attemptId, flow, methodId, signal: controller.signal })[Symbol.asyncIterator]();
        try {
          const first = await reader.next();
          assert.ok(!first.done && first.value.kind === 'authentication' && first.value.progress.status === 'awaiting_user');
          assert.equal(resolveAgentAuthenticationInteraction(flow, first.value.progress)?.kind, flow);
          assert.deepEqual(await auth.cancel({ attemptId, reason: 'user_requested' }), { status: 'canceled' });
          controller.abort();
          const after: unknown[] = [];
          for (let row = await reader.next().catch(() => undefined); row && !row.done; row = await reader.next().catch(() => undefined)) {
            after.push(status(row));
          }
          assert.ok(after.length <= 1 && after.every((value) => value === 'canceled'), `at most one canceled progress: ${String(after)}`);
          assert.equal(cancels(harness.requests()), 1, 'one cancel reached OpenCode');
        } finally {
          controller.abort();
          await reader.return?.();
          await harness.dispose();
        }
        // The cancel's result is the cancel's own receipt; its reader left without the attempt's outcome (the 09:46 ruling).
        assert.deepEqual(late, ['integration.oauth.cancel']);
      });
    }

    test(`${route} ${mode}: a reader held at its prompt, its attempt canceled and the instance disposed, keeps nothing scheduled`, async () => {
      const timers = () => process.getActiveResourcesInfo().filter((kind) => kind === 'Timeout').length;
      const harness = await signIn(mode, raw, { events: ['native-turn'], oauth: { [METHOD_ID]: { polls: 100, outcome: 'complete' } } },
        { limits: LIMITS });
      const before = timers();
      const auth = port(harness.instance);
      const reader = auth.start({ attemptId: 'login:test-value-0000', flow: 'browser', methodId: METHOD_ID })[Symbol.asyncIterator]();
      assert.equal(status(await reader.next()), 'awaiting_user');
      assert.deepEqual(await auth.cancel({ attemptId: 'login:test-value-0000' }), { status: 'canceled' });
      await harness.dispose();
      await delay(200);
      // Process-wide: earlier tests' timers may expire meanwhile, and a leak shows as more.
      const remaining = timers();
      assert.ok(remaining <= before, `the login's deadline keeps no process alive for a reader that never reads again (${remaining} of ${before})`);
    });

    for (const lost of [false, true]) {
      for (const leaving of LEAVING) {
        const schedule = leaving.length === 0 ? 'both wait' : `${leaving.join(' then ')} ${leaving.length === 1 ? 'leaves' : 'leave'}`;
        test(`${route} ${mode} joined cancels with OpenCode's answer ${lost ? 'lost' : 'held'}, ${schedule}: each caller gets its own receipt, the reader the outcome once`,
          async () => {
            const late: unknown[] = [];
            const gate = heldCancel(lost);
            const harness = await signIn(mode, raw, { events: ['native-turn'], oauth: { [METHOD_ID]: { polls: 100, outcome: 'complete' } } },
              { limits: LIMITS, fetch: gate.fetch, onDiagnostic(entry) { if (entry.reasonCode === LATE) late.push(entry.operation); } });
            const auth = port(harness.instance);
            const attemptId = 'login:test-value-0000';
            const reader = auth.start({ attemptId, flow: 'browser', methodId: METHOD_ID })[Symbol.asyncIterator]();
            try {
              assert.equal(status(await reader.next()), 'awaiting_user');
              const callers = { first: new AbortController(), second: new AbortController() };
              const cancel = (caller: Caller) => Promise.resolve(auth.cancel({ attemptId, signal: callers[caller].signal })).then((result) => result.status);
              const first = cancel('first');
              assert.equal(await Promise.race([gate.entered.then(() => 'sent'), delay(4500, 'unsent', { ref: false })]), 'sent');
              const receipts = { first, second: cancel('second') };
              for (const caller of leaving) {
                callers[caller].abort();
                assert.equal(await promptly(receipts[caller]), 'accepted', `${caller} left`);
              }
              gate.release();
              // A spawned server's stop settles a cancel whose answer was lost; on an attached server the result stays unknown.
              const confirmed = lost && mode === 'attached' ? 'accepted' : 'canceled';
              const expected = (caller: Caller) => (leaving.includes(caller) ? 'accepted' : confirmed);
              assert.deepEqual({ first: await receipts.first, second: await receipts.second }, { first: expected('first'), second: expected('second') });
              assert.equal(status(await reader.next()), 'canceled');
              assert.equal((await reader.next()).done, true);
              assert.equal(cancels(harness.requests()), lost && mode === 'attached' ? 2 : 1, 'the reader confirms an unknown cancel once more');
            } finally {
              gate.release();
              await reader.return?.();
              await harness.dispose();
            }
            assert.deepEqual(late, [], 'the held reader received the attempt\'s outcome, and nothing else reports it');
          });
      }
    }
  }
}
