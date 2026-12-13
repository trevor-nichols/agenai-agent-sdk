import assert from 'node:assert/strict';
import test from 'node:test';
import { PassThrough } from 'node:stream';
import { createClaudeCodeLedger } from '../src/node/session/ledger.js';
import { createClaudeCodeDisposer } from '../src/node/session/disposal.js';
import { createClaudeCodeCleanupOwner } from '../src/node/session/cleanup.js';
import { claudeCodeBackgroundWrite } from '../src/node/session/callerWait.js';
import { createClaudeCodeSender } from '../src/node/session/sent.js';
import { openClaudeCodeConnection } from '../src/node/session/native.js';

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
const gate = <T>() => Promise.withResolvers<T>();
function makeDisposal(ledger = createClaudeCodeLedger(), sessions = new Set<() => Promise<unknown>>(), reads = () => Promise.resolve()) {
  return createClaudeCodeDisposer({ ledger, sessions, reads, deadlineMs: 500, unconfirmed: () => undefined });
}
test('disposal calls each session admitted after its first snapshot', async () => {
  const ledger = createClaudeCodeLedger();
  const sessions = new Set<() => Promise<unknown>>();
  const read = gate<void>();
  const dispose = makeDisposal(ledger, sessions, () => read.promise);
  const disposing = dispose();
  await flush();
  let closed = 0;
  sessions.add(async () => { closed++; });
  read.resolve();
  assert.deepEqual([await disposing, closed], [{ cleanup: 'completed' }, 1]);
});

test('an owed stop gets retried before an unrelated read releases', async () => {
  const ledger = createClaudeCodeLedger();
  const read = gate<void>();
  const dispose = makeDisposal(ledger, undefined, () => read.promise);
  const disposing = dispose();
  let stops = 0;
  ledger.processes.add(async () => { stops += 1; return true; }).ended(false);
  await flush();
  const beforeRelease = stops;
  read.resolve();
  await disposing;
  assert.equal(beforeRelease, 1);
});

test('a joined cleanup call does not run begin again', async () => {
  const step = gate<{ cleanup: 'completed' }>();
  let begins = 0;
  let joined: Promise<unknown> | undefined;
  const owner = createClaudeCodeCleanupOwner<string>({
    deadlineMs: () => 100, begin: () => { if (++begins === 1) joined = owner.call('different'); }, run: () => step.promise,
  });
  const first = owner.call('original');
  step.resolve({ cleanup: 'completed' });
  await Promise.all([first, joined]);
  assert.equal(begins, 1);
});

test('a connection close does not cache success across a failed late child', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const ledger = createClaudeCodeLedger();
  const children: { gone: ReturnType<typeof gate<{ code: number; signal: null }>>; stops: number }[] = [];
  let spawn!: (options: object) => unknown;
  const connection = await openClaudeCodeConnection({
    sdk: { query: ({ options }: { options: { spawnClaudeCodeProcess: typeof spawn } }) => {
      spawn = options.spawnClaudeCodeProcess;
      spawn({ command: 'test-scripted', args: [], env: {} });
      return { close() {}, async initializationResult() { return {}; } };
    } } as never, options: {} as never, registry: ledger.processes,
    host: {
      start: () => {
        const gone = gate<{ code: number; signal: null }>();
        const pid = 101 + children.length;
        children.push({ gone, stops: 0 });
        return { pid, stdin: new PassThrough(), stdout: new PassThrough(), exited: gone.promise,
          assertAlive: () => undefined, stderrBytes: () => 0, terminate: async () => undefined };
      },
      stop: async ({ pid }) => {
        const child = children[pid - 101]!;
        child.stops++;
        return pid === 101 || child.stops >= 2;
      },
    },
  });
  children[0]!.gone.resolve({ code: 0, signal: null });
  assert.equal(await connection.close(), true);
  spawn({ command: 'test-scripted', args: [], env: {} });
  t.mock.timers.tick(3000);
  await flush();
  assert.deepEqual([children[1]!.stops, connection.owed()], [1, true]);
  const closing = connection.close();
  t.mock.timers.tick(3000);
  await flush();
  await closing;
  assert.deepEqual([children[1]!.stops, connection.owed()], [2, false]);
});

test('the ledger holds the exact write receipt until its receiver reports the effect or exits', async () => {
  const exit = gate<void>();
  const receipts: Promise<unknown>[] = [];
  const sender = createClaudeCodeSender({
    report: () => undefined,
    exited: () => exit.promise, owe: (_name, promise) => receipts.push(promise),
    control: () => ({
      applyFlagSettings: async () => {}, setModel: async () => {}, setPermissionMode: async () => undefined, stopTask: async () => {},
      interrupt: async () => {},
    }),
  });
  const first = sender.input([claudeCodeBackgroundWrite], 'steer', () => undefined, (frame) => frame.command_uuid === 'one');
  const second = sender.input([claudeCodeBackgroundWrite], 'steer', () => undefined, (frame) => frame.command_uuid === 'two');
  assert.equal(receipts[0], first);
  assert.equal(receipts[1], second);
  sender.observe({ command_uuid: 'one', agent_id: 'child' });
  sender.observe({ command_uuid: 'unrelated' });
  let settled = false;
  void first.then(() => { settled = true; });
  await flush();
  assert.equal(settled, false);
  sender.observe({ command_uuid: 'one' });
  assert.deepEqual(await first, { kind: 'answered', value: undefined });
  assert.equal(sender.owed(), true);
  // A later acknowledged withdrawal settles exactly the matching input, even after a refused first attempt.
  const queued = sender.input([claudeCodeBackgroundWrite], 'steer', () => undefined, () => false, 'queued');
  let withdrawals = 0;
  await sender.stop([claudeCodeBackgroundWrite], 'withdraw', 'queued', async () => ++withdrawals === 2);
  sender.retry([claudeCodeBackgroundWrite]);
  await flush();
  exit.resolve();
  assert.deepEqual(await queued, { kind: 'answered', value: undefined });
  assert.deepEqual(await second, { kind: 'unanswered' });
  assert.equal(sender.owed(), false);
});
