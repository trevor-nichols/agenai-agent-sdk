// ------------------------------------------------------------------------------------------------
//                sessionStopTold.test.ts - Work the session's stop refuses or cuts short reaches the application as that stop, wherever it is raised (item 7, Codex's review 41 A)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { collectOpenCodeTurn, OPENCODE_TEST_SESSION, openCodeTurn } from './support/harness.js';
import { direct, fetchGate, invoke, LIMITS, RECORDED, selection, SERVERS, SESSION_PATH } from './support/lifecycleScene.js';

const STOPPED = 'opencode_provider_session_closed';
/** What the provider threw: the runtime hands a delegated operation's failure on as its cause. */
const own = (value: unknown): unknown => (value instanceof Error && value.name === 'AgentProviderDelegatedOperationError' ? own(value.cause) : value);
const told = (value: unknown) => {
  const error = own(value);
  return error instanceof Error ? { error: error.name, code: (error as { reasonCode?: string }).reasonCode } : error;
};

for (const [kind, create] of SERVERS) {
  test(`on a ${kind} server, an operation, a turn before its prompt and a selection the session's stop overtakes each reach the application `
    + 'as that one stop', { timeout: 30_000 }, async () => {
    // An operation: a revert whose read close overtakes fails as the session's stop, never as the read it cut short. On
    // the registry OpenCode's revert passes back the close's reason, and the runtime ends the operation with it.
    for (const raw of [true, false]) {
      const gate = fetchGate((pathname, method) => pathname === `${SESSION_PATH}/message` && method === 'GET', { answerFirst: true });
      const scene = { ...RECORDED, messages: { [OPENCODE_TEST_SESSION]: [{ id: 'msg_revertible', type: 'user' }] } } as never;
      const options = { limits: LIMITS, fetch: gate.fetch };
      const harness = raw ? await direct(kind, scene, options) : await create(scene, { options });
      try {
        const session = await harness.resumeSession();
        gate.arm();
        const reverting = invoke(session, 'revert-last-turn').catch((error: Error) => error);
        await gate.entered;
        const closing = session.close({ reason: 'idle' });
        gate.release();
        const operation = own(await reverting) as Error;
        await closing;
        assert.deepEqual(raw ? told(operation) : { error: operation.name, message: operation.message },
          raw ? { error: 'OpenCodeProviderSessionError', code: STOPPED } : { error: 'AbortError', message: 'The provider session was closed.' });
      } finally {
        gate.release();
        await harness.dispose();
      }
    }

    // Before close, an abort is the application's own: a revert it aborts, its read held, ends its caller's wait with that abort.
    for (const raw of [true, false]) {
      const aborting = fetchGate((pathname, method) => pathname === `${SESSION_PATH}/message` && method === 'GET', { answerFirst: true });
      const scene = { ...RECORDED, messages: { [OPENCODE_TEST_SESSION]: [{ id: 'msg_revertible', type: 'user' }] } } as never;
      const options = { limits: LIMITS, fetch: aborting.fetch };
      const open = raw ? await direct(kind, scene, options) : await create(scene, { options });
      try {
        const session = await open.resumeSession();
        aborting.arm();
        const controller = new AbortController();
        const reverting = invoke(session, 'revert-last-turn', undefined, controller.signal).catch((error: Error) => error);
        await aborting.entered;
        controller.abort();
        aborting.release();
        assert.equal(own(await reverting), controller.signal.reason);
      } finally {
        aborting.release();
        await open.dispose();
      }
    }

    // A selection whose catalog read close overtakes is a failed result with the same code.
    const catalog = fetchGate((pathname) => pathname === '/api/agent', { answerFirst: true });
    const selecting = await create(RECORDED as never, { options: { limits: LIMITS, fetch: catalog.fetch } });
    try {
      const session = await selecting.resumeSession();
      catalog.arm();
      const pending = selection(session, 'agent', 'triage');
      await catalog.entered;
      const closing = session.close({ reason: 'idle' });
      catalog.release();
      const result = await pending;
      await closing;
      assert.deepEqual({ status: result.status, code: result.error?.code }, { status: 'failed', code: STOPPED });
    } finally {
      catalog.release();
      await selecting.dispose();
    }

    // A turn close stops before its prompt ends canceled, its reason the same stop.
    const turning = await direct(kind, RECORDED as never, { limits: LIMITS });
    try {
      const session = await turning.resumeSession();
      let closing: Promise<unknown> | undefined;
      const turn = await collectOpenCodeTurn(session, { ...openCodeTurn('Close before this prompt', 'close-before-prompt'),
        onProviderExecutionStarted() { closing = Promise.resolve(session.close({ reason: 'idle' })).catch((error: Error) => error); } });
      await closing;
      const completed = turn.events.findLast((event) => event.type === 'turn.completed')?.payload as { outcome?: string; reason?: string } | undefined;
      assert.deepEqual({ outcome: completed?.outcome, reason: completed?.reason }, { outcome: 'canceled', reason: STOPPED });
    } finally {
      await turning.dispose();
    }
  });

  // A caller's own abort never reaches the session's stop wording; a connection lost while the session is open does.
  test(`on a ${kind} server, while the session is open, an operation whose connection is lost fails as that loss, never as the `
    + 'session\'s stop', { timeout: 30_000 }, async () => {
    let lost = false;
    const fetch: typeof globalThis.fetch = (input, init) => {
      const { pathname } = new URL(input instanceof Request ? input.url : String(input));
      return lost && pathname === `${SESSION_PATH}/message` && (init?.method ?? 'GET') === 'GET'
        ? Promise.reject(new TypeError('fetch failed')) : globalThis.fetch(input, init);
    };
    const scene = { ...RECORDED, messages: { [OPENCODE_TEST_SESSION]: [{ id: 'msg_revertible', type: 'user' }] } } as never;
    const harness = await direct(kind, scene, { limits: LIMITS, fetch });
    try {
      const session = await harness.resumeSession();
      lost = true;
      const failure = own(await invoke(session, 'revert-last-turn').catch((error: unknown) => error));
      assert.deepEqual({ ...told(failure) as object, category: (failure as { category?: string }).category },
        { error: 'OpenCodeTransportError', code: 'opencode_transport_unavailable', category: 'unavailable' });
    } finally {
      await harness.dispose();
    }
  });
}
