// ------------------------------------------------------------------------------------------------
//                deadlines.test.ts - Login, unlock and discovery deadlines at the exact millisecond
// ------------------------------------------------------------------------------------------------
// Each bound runs under fake time and is checked one millisecond before it and at it, with no
// allowance, so an overrun or an early expiry by any amount fails.

import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import test, { type TestContext } from 'node:test';
import type { SdkAuthStatus, SdkLoginOptions } from '@cursor/sdk';
import type { CursorSdkModule } from '../src/node/index.js';
import { createCursorCredentialGuard } from '../src/node/credentials.js';
import { createUnlockAttempts } from '../src/node/unlockAttempts.js';
import { createScriptedCursorSdk } from '../src/testing/index.js';
import { open } from './support.js';
import { holdReads, mcpWorkspace } from './support/mcpFixtures.js';
import { compatibility } from './support/recordings.js';

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
async function tick(t: TestContext, ms: number) {
  t.mock.timers.tick(ms);
  for (let round = 0; round < 8; round++) await settle();
}
function observed<T>(work: Promise<T>) {
  const state: { value?: T; settled: boolean } = { settled: false };
  void work.then((value) => { state.value = value; state.settled = true; });
  return state;
}
// Taken before any test mocks the timers, so a watchdog runs in real time while the mocked clock stands still.
const { setTimeout: realSetTimeout, clearTimeout: realClearTimeout } = globalThis;
/** `work`'s value, or a failure naming `expected` once it has not settled within `ms` of real time. */
async function within<T>(work: Promise<T>, expected: string, ms = 5_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = realSetTimeout(() => reject(new Error(`Expected ${expected} within ${ms} ms.`)), ms);
  });
  try {
    return await Promise.race([work, expired]);
  } finally {
    realClearTimeout(timer);
  }
}

for (const [label, ms] of [['five seconds away', 5_000], ['thirty days away, past the timer cap,', 30 * 24 * 60 * 60 * 1_000]] as const) {
  test(`a login deadline ${label} expires exactly at it`, async (t) => {
    const now = Date.UTC(2026, 10, 27);
    const entered = Promise.withResolvers<SdkLoginOptions>();
    const sdk = createScriptedCursorSdk(compatibility);
    const status: SdkAuthStatus = { status: 'logged-out' };
    const port: CursorSdkModule = { ...sdk, getDefaultSdkAuthPath: () => '/tmp/cursor-scripted-auth-deadline/auth.json',
      Cursor: { ...sdk.Cursor, auth: {
        async status() { return status; },
        async login(options = {}) {
          entered.resolve(options);
          await new Promise((_resolve, reject) => options.signal?.addEventListener('abort', () => reject(new DOMException('Canceled', 'AbortError'))));
          throw new Error('unreachable');
        },
        async logout() {},
      } } };
    const { registry, instance } = await open({ credentials: 'harness-login', sdk: async () => port });
    try {
      const auth = instance.adapter.authentication;
      if (auth.kind !== 'supported') throw new Error('login required');
      t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now });
      const reader = auth.start({ attemptId: 'attempt:deadline', flow: 'browser', deadlineAt: new Date(now + ms).toISOString() })[Symbol.asyncIterator]();
      const first = observed(reader.next());
      const native = await entered.promise;
      await tick(t, ms - 1);
      assert.equal(native.signal?.aborted, false);
      assert.equal(first.settled, false);
      await tick(t, 1);
      assert.equal(native.signal?.aborted, true);
      assert.equal(first.value?.value?.progress.status, 'expired');
      assert.equal((await reader.next()).done, true);
    } finally {
      t.mock.timers.reset();
      await registry.dispose();
    }
  });
}

test('a publication waits for passphrase attempts exactly one second from when it starts waiting', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const attempts = createUnlockAttempts(['-----BEGIN ENCRYPTED PRIVATE KEY-----'], () => undefined);
  // A store read in flight holds the offered candidate, so the attempts stay busy.
  const reading = attempts.reading();
  attempts.offer(['test-value-0000-passphrase']);
  await tick(t, 250);
  const waiting = observed(attempts.pending()!);
  await tick(t, 999);
  assert.equal(waiting.settled, false);
  await tick(t, 1);
  assert.deepEqual(waiting, { settled: true, value: false });
  // A waiter whose signal aborts settles at once and leaves no timer behind.
  const controller = new AbortController();
  const abandoned = observed(attempts.pending(controller.signal)!);
  controller.abort();
  await settle();
  assert.deepEqual(abandoned, { settled: true, value: false });
  attempts.close();
  reading();
});

test('each MCP discovery read ends incomplete exactly one second after its own start', async (t) => {
  const [first, second] = [await mcpWorkspace(t), await mcpWorkspace(t)];
  const lateKey = 'test-value-0000-late-project';
  await writeFile(second.file, JSON.stringify({ mcpServers: { delayed: { url: 'https://example.invalid/mcp',
    headers: { Authorization: 'Bearer ' + lateKey } } } }));
  const gate = holdReads(t, first.file, second.file);
  const guard = createCursorCredentialGuard({ kind: 'stored_login', inheritedApiKey: undefined }, { settingSources: ['project'] });
  t.after(() => guard.release());
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const earlier = observed(guard.refreshMcpCredentials([first.workspace], undefined, false)!);
  await gate.scans[0]!.entered.promise;
  await tick(t, 500);
  const laterRead = guard.refreshMcpCredentials([second.workspace], undefined, false)!;
  const later = observed(laterRead);
  await gate.scans[1]!.entered.promise;
  await tick(t, 499);
  assert.equal(earlier.settled, false);
  await tick(t, 1);
  assert.deepEqual(earlier, { settled: true, value: ['cursor_credential_discovery_timeout'] });
  // The later read is bound by its own start, so it can still finish a millisecond before it: the
  // mocked clock stays there while the released file is read.
  await tick(t, 499);
  assert.equal(later.settled, false);
  gate.scans[1]!.release.resolve();
  await within(laterRead, 'the later read to finish once its file is released');
  assert.deepEqual(later, { settled: true, value: [] });
  assert(guard.snapshot().secrets.includes(lateKey));
});

test('a later MCP discovery read still pending at its own bound ends incomplete there', async (t) => {
  const { workspace, file } = await mcpWorkspace(t);
  const gate = holdReads(t, file);
  const guard = createCursorCredentialGuard({ kind: 'stored_login', inheritedApiKey: undefined }, { settingSources: ['project'] });
  t.after(() => guard.release());
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await tick(t, 500);
  const read = observed(guard.refreshMcpCredentials([workspace], undefined, false)!);
  await gate.scans[0]!.entered.promise;
  await tick(t, 999);
  assert.equal(read.settled, false);
  await tick(t, 1);
  assert.deepEqual(read, { settled: true, value: ['cursor_credential_discovery_timeout'] });
  assert.equal(gate.scans[0]!.signal?.aborted, true);
});
