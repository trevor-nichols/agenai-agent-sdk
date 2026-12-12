// ------------------------------------------------------------------------------------------------
//                openingCleanup.test.ts - Review 33 A: an opening's cleanup is disposal's (W3, W4), its caller answered at its abort
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { createOpenCodeHarness, OPENCODE_TEST_SESSION_ID, openCodeSelectedConfiguration } from './support/harness.js';
import { RECORDED } from './support/lifecycleScene.js';
import { alive } from './support/processes.js';
import { nativeFetch, outcomeOf } from './support/writeScene.js';

const createPost = (url: Parameters<typeof fetch>[0], init?: RequestInit) => init?.method === 'POST' && new URL(String(url)).pathname === '/api/session';

test('an opening aborted during disposal answers at once; the create OpenCode never answered holds its cleanup until the server\'s output is read to its end, each retry joining that cleanup', { timeout: 10_000 }, async () => {
  const [posted, allowAnswer, releaseEntered, allowRelease] = [Promise.withResolvers<void>(), Promise.withResolvers<void>(),
    Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const controller = new AbortController();
  let armed = false;
  const harness = await createOpenCodeHarness(RECORDED, { native: true, options: {
    limits: { serverStartTimeoutMs: 1600, requestTimeoutMs: 900, closeTimeoutMs: 200, disposeTimeoutMs: 400, terminationGraceMs: 90 },
    async fetch(url, init) {
      const reply = await nativeFetch(url, init);
      if (createPost(url, init)) {
        posted.resolve();
        await allowAnswer.promise;
      }
      if (new URL(String(url)).pathname === '/api/event' && reply.body) {
        // The event stream's end held while armed: the create's settlement, the opening's cleanup and disposal wait on it.
        const reader = reply.body.getReader();
        return new Response(new ReadableStream<Uint8Array>({
          async pull(stream) {
            const next = await reader.read().catch(() => ({ done: true as const, value: undefined }));
            if (!next.done) return stream.enqueue(next.value);
            if (armed) {
              releaseEntered.resolve();
              await allowRelease.promise;
            }
            stream.close();
          },
          cancel: (reason) => reader.cancel(reason),
        }), { status: reply.status, headers: reply.headers });
      }
      return reply;
    },
  } });
  const pids = () => harness.requests().filter(({ kind }) => kind === 'launch').map(({ pid }) => pid as number).filter(alive);
  let [opening, first, second]: Promise<string>[] = [];
  try {
    opening = outcomeOf(harness.instance.adapter.createSession({ sessionId: OPENCODE_TEST_SESSION_ID, workingDirectory: harness.workspace,
      configuration: openCodeSelectedConfiguration(), signal: controller.signal, onBindingCreated() {} }));
    await posted.promise;
    armed = true;
    controller.abort();
    first = outcomeOf(harness.instance.dispose());
    await releaseEntered.promise;
    const earlyOpen = await Promise.race([opening, delay(120, 'pending')]);
    const firstResult = await first;
    const liveAtDeadline = pids().length;
    second = outcomeOf(harness.instance.dispose());
    const retryResult = await second;
    allowAnswer.resolve();
    allowRelease.resolve();
    await opening;
    const final = await outcomeOf(harness.instance.dispose());
    assert.notEqual(earlyOpen, 'pending');
    // Its process is stopped at once; the create stays owed until its output is read to its end (item 7).
    assert.deepEqual({ firstResult, retryResult, liveAtDeadline, final, finalPids: pids() }, { firstResult: 'opencode_instance_dispose_deadline_exceeded',
      retryResult: 'opencode_instance_dispose_deadline_exceeded', liveAtDeadline: 0, final: 'resolved', finalPids: [] });
  } finally {
    allowAnswer.resolve();
    allowRelease.resolve();
    await Promise.allSettled([opening, first, second]);
    await harness.dispose();
  }
});

// W3 and W4's proof: without either wait, disposal reports success while the opening's cleanup failed.
test('an opening cleanup that fails once its server exited is an instance cleanup failure', { timeout: 10_000 }, async () => {
  const [posted, allowAnswer] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const kill = process.kill;
  const harness = await createOpenCodeHarness(RECORDED, { native: true, options: {
    limits: { serverStartTimeoutMs: 1800, requestTimeoutMs: 900, closeTimeoutMs: 250, disposeTimeoutMs: 800, terminationGraceMs: 250 },
    async fetch(url, init) {
      const reply = await nativeFetch(url, init);
      if (createPost(url, init)) {
        posted.resolve();
        await allowAnswer.promise;
      }
      return reply;
    },
  } });
  let opening: Promise<string> | undefined;
  try {
    opening = outcomeOf(harness.instance.adapter.createSession({ sessionId: OPENCODE_TEST_SESSION_ID, workingDirectory: harness.workspace,
      configuration: openCodeSelectedConfiguration(), onBindingCreated() {} }));
    await posted.promise;
    const target = harness.requests().filter(({ kind }) => kind === 'launch').map(({ pid }) => pid as number).filter(alive).at(-1);
    assert.ok(target);
    // The server exits at its SIGTERM; the process group's SIGKILL after it fails, the opening's cleanup with it.
    process.kill = ((pid: number, signal?: NodeJS.Signals | number) => {
      if (pid !== -target) return kill(pid, signal);
      if (signal === 'SIGTERM') return kill(target, signal);
      if (signal === 'SIGKILL') throw Object.assign(new Error('scripted stop failure after the process exited'), { code: 'EIO' });
      return kill(target, signal);
    }) as typeof process.kill;
    const first = await outcomeOf(harness.instance.dispose());
    assert.deepEqual({ first, alive: alive(target) }, { first: 'opencode_instance_cleanup_failed', alive: false });
  } finally {
    process.kill = kill;
    allowAnswer.resolve();
    await opening;
    await Promise.resolve(harness.instance.dispose()).catch(() => undefined);
    await harness.dispose();
  }
});
