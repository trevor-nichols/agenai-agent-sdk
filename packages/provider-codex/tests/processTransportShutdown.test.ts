// ------------------------------------------------------------------------------------------------
//                processTransportShutdown.test.ts - Codex app-server termination and kill escalation - Dependencies: none
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import {
  CodexAppServerProcessTransportError,
  createCodexAppServerProcessTransport,
} from '../src/node/processTransport.js';

/** A child that exits a while after its input ends, on one signal, or never, and records what reached it in order. */
class SignalControlledCodexProcess extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly pid = 12_345;
  readonly observed: string[] = [];
  killed = false;

  constructor(private readonly exitOnSignal: NodeJS.Signals | null, exitAfterInputEndsMs?: number) {
    super();
    this.stdin.resume().once('end', () => {
      this.observed.push('input ended');
      if (exitAfterInputEndsMs !== undefined) setTimeout(() => this.exit(0, null), exitAfterInputEndsMs);
    });
  }

  kill(signal: NodeJS.Signals = 'SIGTERM'): boolean {
    this.killed = true;
    this.observed.push(signal);
    if (signal === this.exitOnSignal) queueMicrotask(() => this.exit(null, signal));
    return true;
  }

  private exit(code: number | null, signal: NodeJS.Signals | null): void {
    this.observed.push('exit');
    this.emit('exit', code, signal);
  }
}

function createTransport(
  child: SignalControlledCodexProcess,
  shutdown: { readonly terminationGracePeriodMs: number; readonly terminationKillWaitMs: number },
) {
  return createCodexAppServerProcessTransport({
    authMode: 'chatgpt', binaryPath: '/usr/local/bin/codex', workingDirectory: '/workspace', env: {},
    spawner: () => child,
    ...shutdown,
  });
}

async function settleWithin<T>(operation: Promise<T>, timeoutMs = 1_000): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const watchdog = new Promise<never>((_, reject) => {
    timeout = setTimeout(() => reject(new Error(`Timed out waiting ${timeoutMs}ms for Codex process operation settlement.`)), timeoutMs);
  });
  try {
    return await Promise.race([operation, watchdog]);
  } finally {
    clearTimeout(timeout);
  }
}

test('Codex process transport gives Codex its grace period after its input ends before signalling anything', async () => {
  const child = new SignalControlledCodexProcess('SIGTERM', 30);
  const transport = createTransport(child, { terminationGracePeriodMs: 500, terminationKillWaitMs: 50 });

  await settleWithin(transport.close());

  assert.deepEqual(child.observed, ['input ended', 'exit']);
});

test('Codex process transport escalates an ignored SIGTERM and waits for SIGKILL exit', async () => {
  const child = new SignalControlledCodexProcess('SIGKILL');
  const transport = createTransport(child, { terminationGracePeriodMs: 5, terminationKillWaitMs: 50 });

  await settleWithin(transport.close());

  assert.deepEqual(child.observed, ['input ended', 'SIGTERM', 'SIGKILL', 'exit']);
});

test('Codex process transport reports a bounded shutdown failure when the child never exits', async () => {
  const child = new SignalControlledCodexProcess(null);
  const transport = createTransport(child, { terminationGracePeriodMs: 5, terminationKillWaitMs: 5 });

  const firstClose = transport.close();
  const concurrentClose = transport.close();
  assert.equal(firstClose, concurrentClose);
  await assert.rejects(settleWithin(firstClose, 250), (error: unknown) => {
    assert.ok(error instanceof CodexAppServerProcessTransportError);
    assert.equal(error.reasonCode, 'codex_app_server_shutdown_timeout');
    return true;
  });
  await assert.rejects(concurrentClose);
  assert.deepEqual(child.observed, ['input ended', 'SIGTERM', 'SIGKILL']);
});

test('Codex process transport signals nothing when it closes a process that already failed to spawn', async () => {
  const child = new SignalControlledCodexProcess(null);
  const transport = createTransport(child, { terminationGracePeriodMs: 5, terminationKillWaitMs: 5 });
  const pendingReceive = transport.receive();

  child.emit('error', new Error('spawn failed'));
  child.emit('close', null, null);

  await assert.rejects(pendingReceive, (error: unknown) => {
    assert.ok(error instanceof CodexAppServerProcessTransportError);
    assert.equal(error.reasonCode, 'codex_app_server_process_error');
    assert.equal(error.diagnostics.message, 'spawn failed');
    return true;
  });
  await settleWithin(transport.close(), 250);
  assert.equal(child.observed.some((event) => event.startsWith('SIG')), false);
});
