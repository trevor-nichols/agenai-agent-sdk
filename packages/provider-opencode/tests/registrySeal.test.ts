// ------------------------------------------------------------------------------------------------
//                registrySeal.test.ts - Admission to a disposing instance ends only at the drain's seal (item 7, Codex's review 41 A)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createOpenCodeEventPolicy } from '../src/node/events/eventPolicy.js';
import { startOpenCodeServer } from '../src/node/nativeServer.js';
import { createOpenCodeServerRegistry, OPENCODE_SERVER_STOP_ATTEMPTS, type OpenCodeServerRecord } from '../src/node/serverRegistry.js';
import { alive } from './support/processes.js';

const disposed = (error: unknown) => (error as { reasonCode?: string }).reasonCode === 'opencode_instance_disposed';
const server = () => {
  const exit = Promise.withResolvers<void>();
  const record = { stops: 0, exited: exit.promise, async stop() { record.stops += 1; exit.resolve(); } };
  return record;
};
const never: OpenCodeServerRecord = { exited: new Promise(() => undefined), async stop() { /* never exits */ } };

test('a drain that found nothing pending seals in that step: a server registered after it is refused', async () => {
  const registry = createOpenCodeServerRegistry();
  const first = server();
  registry.register(first);
  await registry.drain();
  assert.throws(() => registry.register(never), disposed);
  assert.deepEqual({ stops: first.stops, size: registry.size() }, { stops: 1, size: 0 });
  await registry.drain();
});

test('a drain whose stop failed every attempt leaves admission open: a later server is owned, and the next drain stops both, then seals', async () => {
  const registry = createOpenCodeServerRegistry();
  const stubborn = Promise.withResolvers<void>();
  let [failing, attempts] = [true, 0];
  registry.register({ exited: stubborn.promise, async stop() { attempts += 1; if (failing) throw new Error('refused'); stubborn.resolve(); } });
  await assert.rejects(registry.drain(), /opencode_server_stop_failed/u);
  const later = server();
  registry.register(later);
  failing = false;
  await registry.drain();
  assert.deepEqual({ attempts, laterStops: later.stops, size: registry.size() }, { attempts: OPENCODE_SERVER_STOP_ATTEMPTS + 1, laterStops: 1, size: 0 });
  assert.throws(() => registry.register(never), disposed);
});

test('owed work that failed, a close still owed at disposal\'s deadline, leaves admission open: its retry starts a server the next drain stops', async () => {
  const registry = createOpenCodeServerRegistry();
  const owed = Promise.reject(new Error('opencode_close_deadline_exceeded'));
  owed.catch(() => undefined);
  await registry.drain(undefined, [owed]);
  const retry = server();
  registry.register(retry);
  await registry.drain();
  assert.deepEqual({ stops: retry.stops, size: registry.size() }, { stops: 1, size: 0 });
  assert.throws(() => registry.register(never), disposed);
});

test('no step lies between the seal\'s check and the end of admission: a server registered as the last acquirer settles is stopped or refused', async () => {
  const outcomes = new Set<string>();
  for (let turns = 0; turns < 12; turns += 1) {
    const registry = createOpenCodeServerRegistry();
    const acquirer = Promise.withResolvers<void>();
    registry.acquiring(acquirer.promise);
    const drained = registry.drain();
    acquirer.resolve();
    for (let turn = 0; turn < turns; turn += 1) await Promise.resolve();
    const late = server();
    let outcome: string;
    try {
      registry.register(late);
      outcome = 'owned';
    } catch (error) {
      outcome = disposed(error) ? 'refused' : 'failed';
    }
    const ended = await Promise.race([drained.then(() => 'drained', () => 'drain failed'), new Promise((resolve) => setTimeout(resolve, 200, 'drain hung'))]);
    outcomes.add(outcome === 'owned' ? `owned, ${late.stops === 1 && registry.size() === 0 ? 'stopped' : 'left running'}, ${ended}` : `${outcome}, ${ended}`);
  }
  assert.deepEqual([...outcomes].sort(), ['owned, stopped, drained', 'refused, drained']);
});

test('an OpenCode its sealed registry refuses is stopped by its starter before the refusal returns', { timeout: 15_000 }, async () => {
  const registry = createOpenCodeServerRegistry();
  await registry.drain();
  const cwd = mkdtempSync(join(tmpdir(), 'oc-seal-'));
  const failures = { enabled: false, report() { /* none expected */ } };
  let child: ChildProcess | undefined;
  try {
    await assert.rejects(startOpenCodeServer({
      binaryPath: process.execPath, cwd, env: { PATH: process.env.PATH ?? '', HOME: cwd }, password: 'seal', onEvent: () => undefined, failures,
      events: createOpenCodeEventPolicy(failures), register: registry.register, terminationGraceMs: 200,
      spawner: (_command, _args, options) => (child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], options)),
    }), disposed);
    assert.deepEqual({ spawned: child?.pid !== undefined, running: alive(child!.pid!), size: registry.size() }, { spawned: true, running: false, size: 0 });
  } finally {
    if (child?.pid && alive(child.pid)) process.kill(child.pid, 'SIGKILL');
    rmSync(cwd, { recursive: true, force: true });
  }
});
