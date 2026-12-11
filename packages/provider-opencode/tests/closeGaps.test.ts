// ------------------------------------------------------------------------------------------------
//                closeGaps.test.ts - Review 28 A's three P1s: the deadline outermost, every close request reached again, an interrupt owed until settled; Codex's 38 A shape 2 (item 7)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { createOpenCodeAttachHarness } from './support/attachHarness.js';
import { OPENCODE_TEST_SESSION } from './support/harness.js';
import { interruptible, settle, started } from './support/interruptibleTurn.js';
import { RECORDED, SESSION_PATH, selection } from './support/lifecycleScene.js';

const nativeFetch = globalThis.fetch;
test('review 28 A P1-1: an early teardown failure, an unrelated opening\'s configuration read holding a refresh for 2 s: public close returns within its deadline', { timeout: 12_000 }, async () => {
  const deadline = 800;
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let [armHold, failActive] = [false, false];
  const harness = await createOpenCodeAttachHarness(RECORDED as never, { options: {
    limits: { serverStartTimeoutMs: deadline / 2, requestTimeoutMs: 4_000 },
    async fetch(url, init) {
      const route = new URL(String(url)).pathname;
      if (route === '/api/session/active' && failActive) throw new TypeError('The native connection reset before HTTP response headers');
      const answer = await nativeFetch(url, init);
      if (route === '/api/config' && armHold) {
        armHold = false;
        entered.resolve();
        await release.promise;
      }
      return answer;
    },
  } });
  let opening: Promise<unknown> | undefined;
  const releaseTimer = setTimeout(() => release.resolve(), 2_000);
  try {
    const session = await harness.resumeSession();
    armHold = true;
    opening = harness.createSession().catch(() => undefined);
    await entered.promise;
    failActive = true;
    const started = performance.now();
    const result = await settle(session.close({ reason: 'idle' }));
    const elapsed = Math.round(performance.now() - started);
    assert.ok(elapsed < deadline + 350, `public close took ${elapsed} ms with a ${deadline} ms deadline`);
    assert.match(String(result), /^opencode_(?:close_deadline_exceeded|interrupt_unconfirmed)$/u);
  } finally {
    clearTimeout(releaseTimer);
    failActive = false;
    release.resolve();
    await opening;
    await harness.dispose();
  }
});

test('review 28 A P1-1: a refusal ends close\'s work early while an unrelated opening holds a refresh for 2 s: public close returns at its deadline with the failure\'s code, withheld', { timeout: 15_000 }, async () => {
  const deadline = 1_000;
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let [armHold, refusing] = [false, true];
  const harness = await createOpenCodeAttachHarness({ ...RECORDED, events: interruptible('msg_review28_held') } as never, { options: {
    limits: { serverStartTimeoutMs: deadline / 2, requestTimeoutMs: 4_000 },
    async fetch(url, init) {
      const route = new URL(String(url)).pathname;
      if (refusing && init?.method === 'POST' && route === `${SESSION_PATH}/interrupt`) {
        return new Response(JSON.stringify({ error: 'conflict' }), { status: 409, headers: { 'content-type': 'application/json' } });
      }
      const answer = await nativeFetch(url, init);
      if (route === '/api/config' && armHold) {
        armHold = false;
        entered.resolve();
        await release.promise;
      }
      return answer;
    },
  } });
  let opening: Promise<unknown> | undefined;
  let outputs: AsyncIterator<unknown> | undefined;
  const releaseTimer = setTimeout(() => release.resolve(), 2_000);
  try {
    const session = await harness.resumeSession();
    outputs = await started(session as never, 'Wait for interruption');
    armHold = true;
    opening = harness.createSession().catch(() => undefined);
    await entered.promise;
    const begun = performance.now();
    const failure = await Promise.resolve(session.close({ reason: 'idle' })).then(() => undefined, (error: unknown) => error as Error & { reasonCode?: string });
    const elapsed = Math.round(performance.now() - begun);
    assert.ok(elapsed < deadline + 350, `public close took ${elapsed} ms with a ${deadline} ms deadline`);
    assert.deepEqual({ reasonCode: failure?.reasonCode, cause: failure?.cause }, { reasonCode: 'opencode_interrupt_unconfirmed', cause: undefined });
  } finally {
    clearTimeout(releaseTimer);
    refusing = false;
    release.resolve();
    await opening;
    await Promise.resolve(outputs?.return?.()).catch(() => undefined);
    await harness.dispose();
  }
});

test('review 28 A P1-2: attached close reaches the restarted peer when the connection drops at its final active-session read', { timeout: 12_000 }, async () => {
  let [armed, afterRestart, activeReadsAfterRestart] = [false, false, 0];
  let lost: Promise<void> | undefined;
  const harness = await createOpenCodeAttachHarness(RECORDED as never, { options: {
    limits: { requestTimeoutMs: 2_400, serverStartTimeoutMs: 1_250 },
    async fetch(url, init) {
      if (new URL(String(url)).pathname === '/api/session/active') {
        if (afterRestart) activeReadsAfterRestart += 1;
        if (armed) {
          armed = false;
          await harness.server().stop();
          lost = delay(450).then(() => harness.restartServer()).then(() => { afterRestart = true; });
        }
      }
      return nativeFetch(url, init);
    },
  } });
  try {
    const session = await harness.resumeSession();
    assert.equal((await selection(session, 'agent', 'triage')).status, 'completed');
    armed = true;
    const result = await settle(session.close({ reason: 'idle' }));
    await lost;
    const record = await (await nativeFetch(new URL(SESSION_PATH, harness.server().url))).json() as { data: { agent: string } };
    assert.deepEqual({ result, restored: record.data.agent, retried: activeReadsAfterRestart > 0 }, { result: 'closed', restored: 'build', retried: true });
  } finally {
    await lost;
    await harness.dispose();
  }
});


test('review 28 A P1-2: attached close reaches the restarted peer and restores the agent after its server is lost interrupting a running plan', { timeout: 12_000 }, async () => {
  const seen: string[] = [];
  let lost: Promise<void> | undefined;
  let arm = false;
  const events = interruptible('msg_review28_plan', [
    { event: { type: 'session.text.started', data: { sessionID: OPENCODE_TEST_SESSION, assistantMessageID: 'msg_review28_answer', ordinal: 0 } } },
  ]);
  const harness = await createOpenCodeAttachHarness({ ...RECORDED, events }, { options: {
    limits: { serverStartTimeoutMs: 1_250, requestTimeoutMs: 2_400, closeTimeoutMs: 1_600, disposeTimeoutMs: 1_800 },
    onDiagnostic: (entry) => { seen.push(entry.reasonCode); },
    async fetch(url, init) {
      if (arm && init?.method === 'POST' && new URL(String(url)).pathname === `${SESSION_PATH}/interrupt`) {
        arm = false;
        await harness.server().stop();
        lost = delay(500).then(() => harness.restartServer());
      }
      return nativeFetch(url, init);
    },
  } });
  let drained: Promise<unknown> | undefined;
  try {
    const session = await harness.resumeSession();
    const outputs = await started(session as never, 'Plan it', '1', 'plan');
    // The response can start the turn before SSE carries the prompt's delivery. Wait for output after delivery.
    for (;;) {
      const answering = await outputs.next();
      assert.equal(answering.done, false, 'the running turn must publish its first item');
      if ((answering.value as { event?: { type: string } })?.event?.type === 'item.started') break;
    }
    drained = (async () => { while (!(await outputs.next()).done) { /* OpenCode's events go on */ } })().catch(() => undefined);
    arm = true;
    await assert.rejects(Promise.resolve(session.close({ reason: 'idle' })), {
      reasonCode: 'opencode_close_deadline_exceeded', owed: ['session.interrupt'],
    });
    await lost;
    const record = await (await nativeFetch(new URL(SESSION_PATH, harness.server().url))).json() as { data: { agent: string } };
    assert.deepEqual({ agent: record.data.agent, warned: seen.includes('opencode_settings_not_restored') }, { agent: 'build', warned: false });
  } finally {
    await lost;
    await harness.dispose();
    await drained;
  }
});

test('review 28 A P1-2: a step OpenCode refuses ends close\'s trying at once: an interrupt answered 409 is not tried again until the deadline', { timeout: 15_000 }, async () => {
  const deadline = 2_500;
  let refusing = true;
  const harness = await createOpenCodeAttachHarness({ ...RECORDED, events: interruptible('msg_review28_refused') } as never, { options: {
    limits: { serverStartTimeoutMs: deadline / 2, requestTimeoutMs: 2_400 },
    async fetch(url, init) {
      if (refusing && init?.method === 'POST' && new URL(String(url)).pathname === `${SESSION_PATH}/interrupt`) {
        return new Response(JSON.stringify({ error: 'conflict' }), { status: 409, headers: { 'content-type': 'application/json' } });
      }
      return nativeFetch(url, init);
    },
  } });
  let outputs: AsyncIterator<unknown> | undefined;
  try {
    const session = await harness.resumeSession();
    outputs = await started(session as never, 'Wait for interruption');
    const begun = performance.now();
    const result = await settle(session.close({ reason: 'idle' }));
    const elapsed = Math.round(performance.now() - begun);
    assert.deepEqual({ result, early: elapsed < deadline / 2 }, { result: 'opencode_interrupt_unconfirmed', early: true }, `close took ${elapsed} ms`);
  } finally {
    refusing = false;
    await Promise.resolve(outputs?.return?.()).catch(() => undefined);
    await harness.dispose();
  }
});

test('Codex review 38 A, shape 2: a close retried after its cleanup failed races its own deadline, never the retried cleanup', { timeout: 30_000 }, async () => {
  const deadline = 1_000;
  let failing = true;
  const harness = await createOpenCodeAttachHarness({ ...RECORDED, events: interruptible('msg_review38_retry') } as never, { options: {
    limits: { serverStartTimeoutMs: deadline / 2, requestTimeoutMs: 2_400 },
    async fetch(url, init) {
      if (failing && init?.method === 'POST' && new URL(String(url)).pathname === `${SESSION_PATH}/interrupt`) {
        return new Response(JSON.stringify({ error: 'interrupt failed' }), { status: 500, headers: { 'content-type': 'application/json' } });
      }
      return nativeFetch(url, init);
    },
  } });
  let outputs: AsyncIterator<unknown> | undefined;
  try {
    const session = await harness.resumeSession();
    outputs = await started(session as never, 'Wait for interruption');
    for (const attempt of ['first', 'retry']) {
      const begun = performance.now();
      const result = await settle(session.close({ reason: 'idle' }));
      const elapsed = Math.round(performance.now() - begun);
      assert.deepEqual({ attempt, result, inTime: elapsed < deadline + 400 }, { attempt, result: 'opencode_close_deadline_exceeded', inTime: true }, `${attempt}: ${elapsed} ms`);
    }
    failing = false;
    assert.equal(await settle(session.close({ reason: 'idle' })), 'closed');
  } finally {
    failing = false;
    await Promise.resolve(outputs?.return?.()).catch(() => undefined);
    await harness.dispose();
  }
});

test('review 28 A P1-3: an interrupt OpenCode failed through a whole disposal stays owed: a retried disposal interrupts until OpenCode reports the execution ended', { timeout: 30_000 }, async () => {
  let failing = true;
  const harness = await createOpenCodeAttachHarness({ ...RECORDED, events: interruptible('msg_review28_dispose') } as never, { options: {
    limits: { serverStartTimeoutMs: 1_250, requestTimeoutMs: 2_400 },
    async fetch(url, init) {
      if (failing && init?.method === 'POST' && new URL(String(url)).pathname === `${SESSION_PATH}/interrupt`) {
        return new Response(JSON.stringify({ error: 'interrupt failed' }), { status: 500, headers: { 'content-type': 'application/json' } });
      }
      return nativeFetch(url, init);
    },
  } });
  const running = async () => Object.hasOwn((await (await nativeFetch(new URL('/api/session/active', harness.server().url))).json() as { data: object }).data,
    OPENCODE_TEST_SESSION);
  const interrupts = () => harness.requests().filter((entry) => entry.method === 'POST' && entry.path === `${SESSION_PATH}/interrupt`).length;
  let outputs: AsyncIterator<unknown> | undefined;
  try {
    outputs = await started(await harness.resumeSession() as never, 'Wait for interruption');
    assert.equal(await running(), true);
    const first = await settle(harness.instance.dispose());
    const afterFirst = interrupts();
    // The first disposal fails, or returns at its own deadline with its cleanup still interrupting (review 29 A).
    assert.match(String(first), /^opencode_instance_(?:cleanup_failed|dispose_deadline_exceeded)$/u);
    assert.equal(await running(), true);
    failing = false;
    const retry = await settle(harness.instance.dispose());
    assert.deepEqual({ retry, running: await running() }, { retry: 'closed', running: false });
    assert.ok(interrupts() > afterFirst, 'the retried disposal interrupted again');
  } finally {
    await Promise.resolve(outputs?.return?.()).catch(() => undefined);
    await harness.dispose();
  }
});
