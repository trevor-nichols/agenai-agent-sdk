// ------------------------------------------------------------------------------------------------
//                disposalWakes.test.ts - Disposal's drain wakes for every registration and stop, each server's retry on its own (item 7, review 31 A)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import test from 'node:test';
import { setImmediate as tick, setTimeout as delay } from 'node:timers/promises';

import { parseAgentProviderConversationId, parseAgentSessionId } from '@agen-ai/agent-protocol';

import { createOpenCodeServerRegistry } from '../src/node/serverRegistry.js';
import { createOpenCodeHarness, openCodeSelectedConfiguration } from './support/harness.js';
import { settle } from './support/interruptibleTurn.js';
import { RECORDED, SESSION_PATH, selection } from './support/lifecycleScene.js';
import { alive } from './support/processes.js';

const nativeFetch = globalThis.fetch;
const agentPost = (url: unknown, init: RequestInit | undefined, agent: string) => new URL(String(url)).pathname === `${SESSION_PATH}/agent`
  && init?.method === 'POST' && (JSON.parse(String(init.body)) as { agent?: string }).agent === agent;

test('review 31 A P1-1: a drain starts the stop of a server registered meanwhile while an earlier one\'s receipt stays open', async () => {
  const registry = createOpenCodeServerRegistry();
  const [firstExit, secondExit, receipt, acquirer] = [Promise.withResolvers<void>(), Promise.withResolvers<void>(), Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  let secondStops = 0;
  registry.register({ exited: firstExit.promise, async stop() { firstExit.resolve(); } }).keep(receipt.promise);
  const drain = registry.drain(Promise.resolve());
  await tick();
  registry.acquiring(acquirer.promise);
  registry.register({ exited: secondExit.promise, async stop() { secondStops += 1; secondExit.resolve(); } });
  acquirer.resolve();
  await tick();
  const beforeAnswer = secondStops;
  receipt.resolve();
  await drain;
  assert.deepEqual({ beforeAnswer, afterAnswer: secondStops, remaining: registry.size() }, { beforeAnswer: 1, afterAnswer: 1, remaining: 0 });
});

test('review 31 A P1-1: a close retried after disposal\'s deadline starts a replacement whose failed stop is retried while an older receipt stays open',
  { timeout: 18_000 }, async () => {
    const kill = process.kill.bind(process);
    const [firstRestore, secondRead, releaseFirst, releaseSecond] = [Promise.withResolvers<number>(), Promise.withResolvers<number>(),
      Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const [firstStopFailed, retryStarted] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    type Launched = { pid: number; ended: PromiseWithResolvers<void>; origin?: string };
    const servers: Launched[] = [];
    let [secondOrigin, secondPath, armed, failing, terms] = ['', '', false, true, 0];
    const nativeId = 'ses_review31_second_0000';
    const scenario = { ...RECORDED, sessions: { ...RECORDED.sessions, [nativeId]: { id: nativeId, agent: 'build' } } };
    const harness = await createOpenCodeHarness(scenario as never, { native: true, options: {
      limits: { serverStartTimeoutMs: 600, requestTimeoutMs: 15_000, terminationGraceMs: 100 },
      spawn(command, args, options) {
        const child = spawn(command, args, options);
        if (!args.includes('serve')) return child;
        const info: Launched = { pid: child.pid!, ended: Promise.withResolvers() };
        servers.push(info);
        child.once('exit', () => info.ended.resolve());
        let out = '';
        child.stdout?.on('data', (chunk: Buffer) => {
          out += chunk.toString();
          info.origin ??= out.match(/server listening on (http:\/\/127\.0\.0\.1:\d+)/u)?.[1];
        });
        return child;
      },
      async fetch(url, init) {
        const { origin, pathname } = new URL(String(url));
        const result = await nativeFetch(url, init);
        if (armed && origin === servers[0]?.origin && agentPost(url, init, 'build')) {
          firstRestore.resolve(result.status);
          await releaseFirst.promise;
        }
        if (armed && origin === secondOrigin && pathname === secondPath && init?.method === 'GET') {
          secondRead.resolve(result.status);
          await releaseSecond.promise;
        }
        return result;
      },
    } });
    try {
      const first = await harness.resumeSession();
      assert.equal((await selection(first, 'agent', 'triage')).status, 'completed');
      const resume = (harness.instance.adapter.resumption as { resumeSession: (context: never) => Promise<typeof first> }).resumeSession;
      const second = await resume({ sessionId: parseAgentSessionId('opencode-review31-second'), workingDirectory: harness.workspace,
        configuration: openCodeSelectedConfiguration(), binding: { conversationId: parseAgentProviderConversationId(nativeId) } } as never);
      assert.equal((await selection(second, 'agent', 'plan')).status, 'completed');
      [secondOrigin, secondPath, armed] = [servers[1]!.origin!, `/api/session/${second.binding.conversationId}`, true];
      const firstClosing = settle(first.close({ reason: 'idle' }));
      assert.equal(await firstRestore.promise, 204);
      const secondClosing = settle(second.close({ reason: 'idle' }));
      assert.equal(await secondRead.promise, 200);
      assert.equal(await settle(harness.instance.dispose()), 'opencode_instance_dispose_deadline_exceeded');
      assert.deepEqual(await Promise.all([firstClosing, secondClosing]), ['opencode_close_deadline_exceeded', 'opencode_close_deadline_exceeded']);
      await tick();
      process.kill = ((target: number, signal?: NodeJS.Signals | number) => {
        const pid = servers[2]?.pid;
        if (!pid || target !== -pid) return kill(target, signal);
        if (signal === 'SIGTERM') {
          terms += 1;
          if (terms > 1) retryStarted.resolve();
          if (failing && terms === 1) return true;
        }
        if (failing && terms === 1 && signal === 'SIGKILL') {
          firstStopFailed.resolve();
          throw Object.assign(new Error('first stop failed'), { code: 'EIO' });
        }
        return alive(pid) ? kill(pid, signal) : true;
      }) as typeof process.kill;
      const retried = settle(second.close({ reason: 'idle' }));
      kill(servers[1]!.pid, 'SIGTERM');
      await servers[1]!.ended.promise;
      releaseSecond.resolve();
      const closed = await retried;
      assert.equal(await Promise.race([firstStopFailed.promise.then(() => 'failed'), delay(800, 'never stopped')]), 'failed', closed);
      const beforeOlderReceipt = await Promise.race([retryStarted.promise.then(() => 'retry started'), delay(450, 'retry blocked')]);
      if (beforeOlderReceipt === 'retry started') await servers[2]!.ended.promise;
      const observed = { beforeOlderReceipt, terms, replacementRunning: alive(servers[2]!.pid), olderServerRunning: alive(servers[0]!.pid) };
      releaseFirst.resolve();
      failing = false;
      assert.equal(await settle(harness.instance.dispose()), 'closed');
      assert.deepEqual(observed, { beforeOlderReceipt: 'retry started', terms: 2, replacementRunning: false, olderServerRunning: true });
    } finally {
      releaseFirst.resolve();
      releaseSecond.resolve();
      process.kill = kill;
      for (const { pid } of servers) if (alive(pid)) kill(pid, 'SIGKILL');
      await harness.dispose().catch(() => undefined);
    }
  });
