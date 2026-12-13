// ------------------------------------------------------------------------------------------------
//                openingWait.test.ts - The opening's wait for its reads is cancellable; controls during it act at once (item 6)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import type { AgentEvent } from '@agen-ai/agent-protocol';
import type { AgentProviderSession, AgentProviderTurnExecution } from '@agen-ai/agent-runtime';

import type { OpenCodeDiagnostic } from '../src/node/index.js';
import {
  collectOpenCodeTurn, createOpenCodeHarness, OPENCODE_TEST_SESSION, OPENCODE_TEST_SESSION_ID, openCodeResumableSession,
  openCodeSelectedConfiguration, openCodeSyntheticTurn, openCodeTurn, until,
} from './support/harness.js';
import { timersDuring } from './support/timers.js';

const message = { sessionID: OPENCODE_TEST_SESSION, assistantMessageID: 'msg_wait0001', ordinal: 0 };
const answering = openCodeSyntheticTurn([
  { event: { type: 'session.text.started', data: message } },
  { event: { type: 'session.text.delta', data: { ...message, delta: 'Done.' } } },
  { event: { type: 'session.text.ended', data: { ...message, text: 'Done.' } } },
], 'msg_wait0001');
/**
 * Each OpenCode process's first configuration read, the server's own, held until the client's deadline; the settings
 * read that follows is answered, so the opening waits for the server's reads alone.
 */
const held = [{ delayMs: 600_000 }];
const REQUEST_TIMEOUT_MS = 5_000;
/** Long before the reads' bound: a control acted on as it arrived. */
const AT_ONCE_MS = 2_000;

type Harness = Awaited<ReturnType<typeof createOpenCodeHarness>>;
const posted = (harness: Harness, pattern: RegExp) => harness.requests()
  .filter((entry) => entry.kind === 'request' && entry.method === 'POST' && pattern.test(String(entry.path)));
/** OpenCode launched `count` times, its latest process asked for its configuration twice: its own read and the settings read. */
const launched = (harness: Harness, count: number) => {
  const entries = harness.requests();
  const launch = entries.findLastIndex((entry) => entry.kind === 'launch');
  return entries.filter((entry) => entry.kind === 'launch').length === count
    && entries.slice(launch).filter((entry) => entry.kind === 'request' && entry.path === '/api/config').length >= 2;
};
const timed = async <T>(work: Promise<T> | T): Promise<Readonly<{ value: T; ms: number }>> => {
  const started = performance.now();
  const value = await work;
  return { value, ms: performance.now() - started };
};

/** Everything a turn published, and the error that ended it, once its outputs end. */
async function drained(execution: AgentProviderTurnExecution): Promise<Readonly<{ events: readonly AgentEvent[]; error?: unknown }>> {
  const events: AgentEvent[] = [];
  try {
    for await (const output of execution.outputs) if (output.kind === 'event') events.push(output.event);
  } catch (error) {
    return { events, error };
  }
  return { events };
}

interface Restart {
  readonly harness: Harness;
  readonly session: AgentProviderSession;
  readonly execution: AgentProviderTurnExecution;
  readonly abort: AbortController;
  readonly ended: ReturnType<typeof drained>;
}

/**
 * A session whose OpenCode exited while idle; its second turn waits while OpenCode starts again, its configuration reads
 * held, and `run` acts during that wait. Returns the provider timers still live once the instance ended. `native` reaches
 * the provider's session directly: the runtime refuses an interrupt or a steer before a turn entered OpenCode, and a
 * turn enters only as its prompt is sent.
 */
function duringRestart(run: (restart: Restart) => Promise<void>, native = false) {
  return timersDuring(async () => {
    const diagnostics: OpenCodeDiagnostic[] = [];
    const harness = await createOpenCodeHarness({ events: [answering], exitWhenIdleMs: 50, configReads: held, sessions: openCodeResumableSession() } as never, {
      options: { limits: { requestTimeoutMs: REQUEST_TIMEOUT_MS, serverStartTimeoutMs: 10_000 }, onDiagnostic: (diagnostic) => diagnostics.push(diagnostic) },
      driverConfiguration: { credentials: 'harness-login' }, native });
    try {
      const session = await harness.createSession();
      await collectOpenCodeTurn(session, openCodeTurn('Work', '1'));
      await until(() => diagnostics.some(({ reasonCode }) => reasonCode === 'opencode_process_exited'), 'OpenCode to exit while idle');
      const abort = new AbortController();
      const execution = session.startTurn({ ...openCodeTurn('Again', '2'), signal: abort.signal });
      const ended = drained(execution);
      await until(() => launched(harness, 2), 'OpenCode to start again, its own configuration read held');
      await delay(200);
      await run({ harness, session, execution, abort, ended });
    } finally {
      await harness.dispose();
    }
  });
}

/**
 * The second turn ended at once, canceled (the runtime ends a turn that never entered OpenCode with no event of its
 * own), and OpenCode never got its prompt.
 */
async function endedAtOnce(restart: Restart, since: number) {
  const { events } = await restart.ended;
  assert.ok(performance.now() - since < AT_ONCE_MS, `the turn ended ${Math.round(performance.now() - since)} ms after`);
  const last = events.at(-1);
  assert.ok(last === undefined || (last.type === 'turn.completed' && last.payload.outcome === 'canceled'), JSON.stringify(events.map(({ type }) => type)));
  await delay(300);
  assert.equal(posted(restart.harness, /\/prompt$/u).length, 1, 'only the first turn\'s prompt reached OpenCode');
}

test('a turn aborted while OpenCode starts again, its reads held, ends at once: no prompt is sent and no timer is left', { timeout: 30_000 }, async () => {
  const timers = await duringRestart(async (restart) => {
    const since = performance.now();
    restart.abort.abort();
    await endedAtOnce(restart, since);
  });
  assert.deepEqual(timers.live, []);
});

test('an interrupt while OpenCode starts again, its reads held, completes at once and ends the turn before its prompt', { timeout: 30_000 }, async () => {
  const timers = await duringRestart(async (restart) => {
    assert.ok(restart.session.interruption.kind === 'supported');
    const since = performance.now();
    const interrupted = await timed(restart.session.interruption.interruptTurn({ turnId: restart.execution.turnId, reason: 'user_requested' }));
    assert.deepEqual(interrupted.value, { status: 'completed' });
    await endedAtOnce(restart, since);
  }, true);
  assert.deepEqual(timers.live, []);
});

test('closing the session while OpenCode starts again, its reads held, resolves at once: the wait ends, no prompt is sent, no timer is left',
  { timeout: 30_000 }, async () => {
    const timers = await duringRestart(async (restart) => {
      const since = performance.now();
      const closed = await timed(restart.session.close({ reason: 'shutdown' }));
      assert.ok(closed.ms < AT_ONCE_MS, `close took ${Math.round(closed.ms)} ms`);
      await endedAtOnce(restart, since);
    });
    assert.deepEqual(timers.live, []);
  });

test('disposing the instance while OpenCode starts again, its reads held, returns at once: no prompt is sent and no timer is left',
  { timeout: 30_000 }, async () => {
    const timers = await duringRestart(async (restart) => {
      const since = performance.now();
      const disposed = await timed(restart.harness.instance.dispose());
      assert.ok(disposed.ms < AT_ONCE_MS, `disposal took ${Math.round(disposed.ms)} ms`);
      await restart.ended;
      assert.ok(performance.now() - since < AT_ONCE_MS);
      assert.equal(posted(restart.harness, /\/prompt$/u).length, 1, 'only the first turn\'s prompt reached OpenCode');
    });
    assert.deepEqual(timers.live, []);
  });

test('a steer and a request answer while OpenCode starts again, its reads held, are answered at once, and the aborted steer is never sent '
  + 'once the turn runs', { timeout: 30_000 }, async () => {
  await duringRestart(async (restart) => {
    assert.ok(restart.session.steering.kind === 'supported');
    const steering = new AbortController();
    const steered = restart.session.steering.steerTurn({ turnId: restart.execution.turnId, parts: [{ type: 'text', text: 'Also check the tests' }],
      signal: steering.signal });
    steering.abort();
    const steer = await timed(steered);
    assert.ok(steer.ms < AT_ONCE_MS && steer.value.status === 'rejected', JSON.stringify(steer));
    const answer = await timed(restart.execution.resolveRequest({ resolution: { requestKind: 'approval', requestId: 'req_not_open', optionId: 'once' } as never }));
    assert.ok(answer.ms < AT_ONCE_MS && answer.value.status === 'rejected' && answer.value.requestState === 'unavailable', JSON.stringify(answer));
    // The opening proceeds at the reads' bound and the turn runs; only its own prompt reaches OpenCode.
    const { events } = await restart.ended;
    assert.equal(events.at(-1)?.type, 'turn.completed');
    const prompts = posted(restart.harness, /\/prompt$/u);
    assert.equal(prompts.length, 2);
    assert.ok(prompts.every((entry) => (entry.body as { delivery?: string } | undefined)?.delivery !== 'steer'));
  }, true);
});

test('a session opening aborted while its reads are held ends at once, and one aborted while OpenCode starts never creates a session',
  { timeout: 30_000 }, async () => {
    const timers = await timersDuring(async () => {
      for (const scenario of [{ configReads: held }, { listenDelayMs: 1_500 }]) {
        const harness = await createOpenCodeHarness({ events: [], ...scenario } as never, {
          options: { limits: { requestTimeoutMs: REQUEST_TIMEOUT_MS, serverStartTimeoutMs: 10_000 } }, driverConfiguration: { credentials: 'harness-login' } });
        try {
          const abort = new AbortController();
          const opening = harness.instance.adapter.createSession({ sessionId: OPENCODE_TEST_SESSION_ID, workingDirectory: harness.workspace,
            configuration: openCodeSelectedConfiguration(), signal: abort.signal, onBindingCreated: () => undefined });
          void Promise.resolve(opening).catch(() => undefined);
          if (scenario.listenDelayMs) await until(() => harness.requests().some((entry) => entry.kind === 'launch'), 'OpenCode to be launched');
          else await until(() => launched(harness, 1), 'the settings read to be answered, the server\'s own read held');
          await delay(scenario.listenDelayMs ? 400 : 200);
          const since = performance.now();
          abort.abort();
          await assert.rejects(Promise.resolve(opening));
          assert.ok(performance.now() - since < AT_ONCE_MS, `the opening ended ${Math.round(performance.now() - since)} ms after`);
          await delay(scenario.listenDelayMs ?? 300);
          if (scenario.listenDelayMs) assert.deepEqual(posted(harness, /^\/api\/session$/u), [], 'no session was created once the opening was aborted');
        } finally {
          await harness.dispose();
        }
      }
    });
    assert.deepEqual(timers.live, []);
  });
