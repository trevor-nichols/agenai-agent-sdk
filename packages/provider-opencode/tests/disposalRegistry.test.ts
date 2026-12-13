// ------------------------------------------------------------------------------------------------
//                disposalRegistry.test.ts - Disposal's registry: a close's replacement owed, held from its registration, and each stop retried on its own (item 7, review 30 A)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { createOpenCodeHarness, until } from './support/harness.js';
import { settle } from './support/interruptibleTurn.js';
import { RECORDED, SESSION_PATH, selection, writes } from './support/lifecycleScene.js';
import { alive } from './support/processes.js';

const nativeFetch = globalThis.fetch;
const agents = (harness: Parameters<typeof writes>[0]) => writes(harness, /\/agent$/u).map(({ body }) => (body as { agent?: string }).agent);

test('review 30 A P1: disposal waits for the replacement its own close starts, and stops it again when its first stop failed', { timeout: 15_000 }, async () => {
  const kill = process.kill.bind(process);
  const pids: number[] = [];
  const reports: string[] = [];
  let attempts = 0;
  const harness = await createOpenCodeHarness(RECORDED as never, { options: {
    limits: { serverStartTimeoutMs: 600, terminationGraceMs: 100 },
    spawn(command, args, options) {
      const child = spawn(command, args, options);
      if (child.pid) pids.push(child.pid);
      return child;
    },
    onDiagnostic: ({ reasonCode }) => { reports.push(reasonCode); },
  } });
  try {
    const session = await harness.resumeSession();
    assert.equal((await selection(session, 'agent', 'triage')).status, 'completed');
    const [original] = pids;
    kill(original!, 'SIGTERM');
    await until(() => !alive(original!) && reports.includes('opencode_process_exited'), 'first server exit');
    process.kill = ((target: number, signal?: NodeJS.Signals | number) => {
      const replacement = pids[1];
      if (!replacement || target !== -replacement) return kill(target, signal);
      if (signal === 'SIGTERM') attempts += 1;
      if (attempts === 1) return true;
      return alive(replacement) ? kill(replacement, signal) : true;
    }) as typeof process.kill;
    // Disposal itself closes the session, whose close starts the replacement after the registry began draining, empty.
    const first = await settle(harness.instance.dispose());
    const replacement = pids[1]!;
    assert.ok(replacement > 0);
    const afterFirst = { first, attempts, running: alive(replacement) };
    const again = await settle(harness.instance.dispose());
    assert.deepEqual({ afterFirst, again, attempts, running: alive(replacement), agents: agents(harness) }, {
      afterFirst: { first: 'closed', attempts: 2, running: false },
      again: 'closed', attempts: 2, running: false, agents: ['triage', 'build'],
    });
  } finally {
    process.kill = kill;
    for (const pid of pids.filter(alive)) kill(pid, 'SIGKILL');
    await harness.dispose().catch(() => undefined);
  }
});

test('review 30 A P2: a drain another session\'s release wakes leaves a close\'s replacement alone while it reads its session', { timeout: 12_000 }, async () => {
  type Launched = { pid: number; exited: Promise<string>; origin?: string };
  const processes: Launched[] = [];
  const [keepingSecondOpen, allowSecondStop] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const [readingFirst, allowFirstRead] = [Promise.withResolvers<number>(), Promise.withResolvers<void>()];
  let armed = false;
  const harness = await createOpenCodeHarness(RECORDED as never, { options: {
    limits: { serverStartTimeoutMs: 1_000, requestTimeoutMs: 4_000 },
    spawn(command, args, options) {
      const child = spawn(command, args, options);
      const exited = Promise.withResolvers<string>();
      const record: Launched = { pid: child.pid!, exited: exited.promise };
      processes.push(record);
      child.once('exit', () => exited.resolve('replacement exited before the read was released'));
      let stdout = '';
      child.stdout?.on('data', (chunk: Buffer) => {
        stdout += chunk.toString();
        record.origin ??= stdout.match(/server listening on (http:\/\/127\.0\.0\.1:\d+)/u)?.[1];
      });
      return child;
    },
    async fetch(url, init) {
      const { origin, pathname } = new URL(String(url));
      const response = await nativeFetch(url, init);
      if (!armed || init?.method !== 'GET') return response;
      if (origin === processes[1]?.origin && pathname === `${SESSION_PATH}/permission`) {
        keepingSecondOpen.resolve();
        await allowSecondStop.promise;
      }
      if (origin === processes[2]?.origin && pathname === SESSION_PATH) {
        readingFirst.resolve(response.status);
        await allowFirstRead.promise;
      }
      return response;
    },
  } });
  try {
    const first = await harness.resumeSession();
    assert.equal((await selection(first, 'agent', 'triage')).status, 'completed');
    await harness.resumeSession();
    process.kill(processes[0]!.pid, 'SIGTERM');
    await processes[0]!.exited;
    armed = true;
    const disposal = settle(harness.instance.dispose());
    await keepingSecondOpen.promise;
    assert.equal(await readingFirst.promise, 200);
    allowSecondStop.resolve();
    await processes[1]!.exited;
    const duringRead = await Promise.race([processes[2]!.exited, delay(250, 'replacement still available')]);
    allowFirstRead.resolve();
    const result = await disposal;
    await until(() => processes.every(({ pid }) => !alive(pid)), 'all scripted servers to exit');
    assert.deepEqual({ duringRead, result, launches: processes.length, writes: agents(harness) },
      { duringRead: 'replacement still available', result: 'closed', launches: 3, writes: ['triage', 'build'] });
  } finally {
    allowSecondStop.resolve();
    allowFirstRead.resolve();
    for (const { pid } of processes) if (alive(pid)) process.kill(pid, 'SIGKILL');
    await harness.dispose().catch(() => undefined);
  }
});

test('review 30 A P3: a probe server\'s failed stop is retried while an unrelated session\'s restore receipt stays open', { timeout: 15_000 }, async () => {
  const kill = process.kill.bind(process);
  const pids: number[] = [];
  const [open, release, attempted] = [Promise.withResolvers<number>(), Promise.withResolvers<void>(), Promise.withResolvers<string>()];
  let [armed, stops] = [false, 0];
  const harness = await createOpenCodeHarness(RECORDED as never, { options: {
    limits: { serverStartTimeoutMs: 500, requestTimeoutMs: 8_000, terminationGraceMs: 100 },
    spawn(command, args, options) {
      const child = spawn(command, args, options);
      if (child.pid) pids.push(child.pid);
      return child;
    },
    async fetch(url, init) {
      const answer = await nativeFetch(url, init);
      if (armed && init?.method === 'POST' && new URL(String(url)).pathname === `${SESSION_PATH}/agent`
        && (JSON.parse(String(init.body)) as { agent?: string }).agent === 'build') {
        open.resolve(answer.status);
        await release.promise;
      }
      return answer;
    },
  } });
  process.kill = ((target: number, signal?: NodeJS.Signals | number) => {
    const probe = pids[0];
    if (!probe || target !== -probe) return kill(target, signal);
    if (signal === 'SIGTERM' && ++stops === 3) attempted.resolve('retry started');
    if (stops <= 2) return true;
    return alive(probe) ? kill(probe, signal) : true;
  }) as typeof process.kill;
  try {
    await harness.instance.configuration!.listConfiguration();
    assert.equal(stops, 1);
    assert.equal(alive(pids[0]!), true);
    const session = await harness.resumeSession();
    assert.equal((await selection(session, 'agent', 'triage')).status, 'completed');
    armed = true;
    const disposed = settle(harness.instance.dispose());
    assert.equal(await open.promise, 204, 'OpenCode accepted the restore, but its receipt is still open');
    const whileHeld = await Promise.race([attempted.promise, delay(3_700, 'retry blocked')]);
    const atRelease = stops;
    release.resolve();
    const result = await disposed;
    assert.deepEqual({ whileHeld, atRelease, result, alive: pids.filter(alive) }, {
      whileHeld: 'retry started', atRelease: 3, result: 'closed', alive: [],
    });
  } finally {
    release.resolve();
    process.kill = kill;
    for (const pid of pids.filter(alive)) kill(pid, 'SIGKILL');
    await harness.dispose().catch(() => undefined);
  }
});
