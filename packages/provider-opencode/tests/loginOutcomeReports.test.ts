// ------------------------------------------------------------------------------------------------
//                loginOutcomeReports.test.ts - A login's outcome reaches its reader or one report, and a cancel of an ended login returns its outcome, on both routes (the 09:46 and 08:00 rulings, review 47 A)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import diagnosticsChannel from 'node:diagnostics_channel';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

import { until } from './support/harness.js';
import { OPENCODE_SIGN_IN_LIMITS as LIMITS, openCodeAuthentication, openCodeSignIn, recordedIntegrations } from './support/signInRoutes.js';

const METHOD_ID = 'openai:chatgpt-browser';
const ATTEMPT = 'login:test-value-0000';
/** The runtime's own report of a terminal its released reader had pulled (version 6). */
const READER_CHANNEL = 'agen-ai:agent-runtime:authentication-reader';
const status = (row: IteratorResult<AgentProviderOutput>) => (row.value?.kind === 'authentication' ? row.value.progress.status : row.done ? 'done' : undefined);
const scene = (polls: number) => ({ events: ['native-turn'], integrations: recordedIntegrations(),
  oauth: { [METHOD_ID]: { polls, outcome: 'complete' } } }) as never;

/** Every report of a login's outcome: OpenCode's write and unread-outcome reports, and the runtime's channel. */
function reports() {
  const seen: string[] = [];
  const runtime = (message: unknown) => { seen.push(`runtime ${(message as { status: string }).status}`); };
  diagnosticsChannel.subscribe(READER_CHANNEL, runtime);
  return {
    seen,
    onDiagnostic(entry: { reasonCode: string; operation?: string; authenticationStatus?: string }) {
      if (entry.reasonCode === 'opencode_write_settled_unawaited') seen.push(entry.operation ?? '');
      if (entry.reasonCode === 'opencode_login_outcome_unread') seen.push(`unread ${entry.authenticationStatus}`);
    },
    stop: () => diagnosticsChannel.unsubscribe(READER_CHANNEL, runtime),
  };
}

/** Holds the first `GET /api/provider` after a status read: the provider's refresh once OpenCode saved the account. */
function heldRefresh() {
  const entered = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  let polled = false;
  let armed = true;
  const fetch: typeof globalThis.fetch = async (url, init) => {
    const path = new URL(String(url)).pathname;
    const answer = await globalThis.fetch(url, init);
    if ((init?.method ?? 'GET') === 'GET' && path.includes('/connect/oauth/')) polled = true;
    if (!armed || !polled || path !== '/api/provider') return answer;
    armed = false;
    entered.resolve();
    await released.promise;
    return answer;
  };
  return { fetch, entered: entered.promise, release: () => released.resolve() };
}

for (const raw of [false, true]) {
  const route = raw ? 'raw' : 'registry';
  for (const mode of ['attached', 'spawned'] as const) {
    for (const cancel of [true, false]) {
      test(`${route} ${mode}: a reader returned at its prompt${cancel ? ', a cancel caller waiting,' : ''} is owed the attempt's outcome once`,
        { timeout: 20_000 }, async () => {
          const told = reports();
          const harness = await openCodeSignIn(mode, raw, scene(100), { limits: LIMITS, onDiagnostic: told.onDiagnostic });
          try {
            const auth = openCodeAuthentication(harness.instance);
            const reader = auth.start({ attemptId: ATTEMPT, flow: 'browser', methodId: METHOD_ID })[Symbol.asyncIterator]();
            assert.equal(status(await reader.next()), 'awaiting_user');
            await reader.return?.();
            // The cancel's result is its own receipt, never the reader's outcome.
            if (cancel) assert.deepEqual(await auth.cancel({ attemptId: ATTEMPT }), { status: 'canceled' });
            await until(() => told.seen.length > 0, 'the attempt\'s outcome reported');
            await delay(300);
          } finally {
            await harness.dispose();
            told.stop();
          }
          assert.deepEqual(told.seen, ['integration.oauth.cancel']);
        });
    }

    test(`${route} ${mode}: a reader that reads the attempt's outcome gets no report beside it`, { timeout: 20_000 }, async () => {
      const told = reports();
      const harness = await openCodeSignIn(mode, raw, scene(100), { limits: LIMITS, onDiagnostic: told.onDiagnostic });
      try {
        const auth = openCodeAuthentication(harness.instance);
        const reader = auth.start({ attemptId: ATTEMPT, flow: 'browser', methodId: METHOD_ID })[Symbol.asyncIterator]();
        assert.equal(status(await reader.next()), 'awaiting_user');
        assert.deepEqual(await auth.cancel({ attemptId: ATTEMPT }), { status: 'canceled' });
        assert.deepEqual([status(await reader.next()), status(await reader.next())], ['canceled', 'done']);
        await delay(300);
      } finally {
        await harness.dispose();
        told.stop();
      }
      assert.deepEqual(told.seen, []);
    });

    for (const leaves of ['return', 'abort'] as const) {
      test(`${route} ${mode}: a reader that leaves by ${leaves} after OpenCode completed the login, before reading it, gets one report of it`,
        { timeout: 20_000 }, async () => {
          const told = reports();
          const gate = heldRefresh();
          const harness = await openCodeSignIn(mode, raw, scene(2), { limits: LIMITS, fetch: gate.fetch, onDiagnostic: told.onDiagnostic });
          try {
            const controller = new AbortController();
            const reader = openCodeAuthentication(harness.instance).start({ attemptId: ATTEMPT, flow: 'browser', methodId: METHOD_ID,
              signal: controller.signal })[Symbol.asyncIterator]();
            assert.equal(status(await reader.next()), 'awaiting_user');
            const terminal = Promise.resolve(reader.next()).then(status, (error: Error) => error.name);
            await gate.entered;
            if (leaves === 'return') await reader.return?.();
            else controller.abort();
            assert.equal(await terminal, leaves === 'return' ? 'done' : 'AbortError');
            gate.release();
            await until(() => told.seen.length > 0, 'the unread outcome reported');
            await delay(300);
          } finally {
            gate.release();
            await harness.dispose();
            told.stop();
          }
          // OpenCode saved the account and no cancel was sent: the outcome itself is the report.
          assert.equal(told.seen.length, 1, told.seen.join(', '));
          assert.match(told.seen[0]!, /^(unread|runtime) completed$/u);
        });
    }

    test(`${route} ${mode}: a cancel after the reader read completed returns completed, before and after the iterator ends`,
      { timeout: 20_000 }, async () => {
        const harness = await openCodeSignIn(mode, raw, scene(2), { limits: LIMITS });
        try {
          const auth = openCodeAuthentication(harness.instance);
          const reader = auth.start({ attemptId: ATTEMPT, flow: 'browser', methodId: METHOD_ID })[Symbol.asyncIterator]();
          assert.deepEqual([status(await reader.next()), status(await reader.next())], ['awaiting_user', 'completed']);
          assert.deepEqual(await auth.cancel({ attemptId: ATTEMPT }), { status: 'completed' });
          assert.equal(status(await reader.next()), 'done');
          assert.deepEqual(await auth.cancel({ attemptId: ATTEMPT }), { status: 'completed' });
        } finally {
          await harness.dispose();
        }
      });
  }
}
