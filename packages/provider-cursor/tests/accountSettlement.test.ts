import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { dirname } from 'node:path';
import test from 'node:test';
import * as sdk from '@cursor/sdk';
import { createCursorProviderDriver, type CursorProviderOptions } from '../src/node/index.js';
import { collect, definition, fakeKey, open } from './support.js';

for (const route of ['driver', 'registry']) for (const scenario of ['early login cancel', 'empty store', 'both leave', 'immediate retry']) {
  test(`${scenario} through the ${route}`, async () => {
    const path = sdk.getDefaultSdkAuthPath();
    assert(path.startsWith(process.env.HOME + '/'));
    const folder = dirname(path);
    mkdirSync(folder, { recursive: true });
    let logouts = 0;
    let logins = 0;
    const options: CursorProviderOptions = { credentials: 'harness-login', settingSources: [],
      sdk: async () => ({ ...sdk, Cursor: { ...sdk.Cursor, auth: { ...sdk.Cursor.auth,
        async login() { logins++; throw new Error('unexpected login'); },
        async logout() { logouts++; await sdk.Cursor.auth.logout(); },
      } } }) };
    const opened = route === 'driver' ? { instance: await createCursorProviderDriver(options).materialize(definition), registry: undefined }
      : await open(options);
    try {
      const auth = opened.instance.adapter.authentication;
      if (auth.kind !== 'supported' || !auth.signOut || !auth.cancel) throw new Error('Expected stored login support');
      if (scenario === 'early login cancel') {
        const cancel = new AbortController();
        const progress = collect(auth.start({ attemptId: 'attempt:early', flow: 'browser' }));
        const receipt = auth.cancel({ attemptId: 'attempt:early', reason: 'user_requested', signal: cancel.signal });
        cancel.abort();
        assert.deepEqual(await receipt, { status: 'canceled' });
        assert.deepEqual((await progress).flatMap(o => o.kind === 'authentication' ? [o.progress.status] : []), ['canceled']);
        assert.equal(logins, 0);
        return;
      }

      if (scenario === 'empty store') {
        const join = new AbortController();
        const first = auth.signOut();
        const second = auth.signOut({ signal: join.signal });
        join.abort();
        assert.deepEqual(await Promise.all([first, second]), [{status: 'completed'}, {status: 'completed'}]);
        assert.equal(logouts, 0);
        return;
      }

      writeFileSync(path, JSON.stringify({ version: 1, backendUrl: 'https://api2.cursor.sh', apiKey: fakeKey,
        apiKeyExpiresAtMs: Date.now() + 120_000, createdAtMs: Date.now() }));
      if (scenario === 'both leave') {
        const a = new AbortController(), b = new AbortController();
        const both = Promise.all([auth.signOut({ signal: a.signal }), auth.signOut({ signal: b.signal })]);
        a.abort(); b.abort();
        assert.deepEqual(await both, [{status: 'canceled'}, {status: 'canceled'}]);
        assert.equal(logouts, 0);
        return;
      }

      chmodSync(folder, 0o500);
      assert.equal((await auth.signOut()).status, 'failed');
      chmodSync(folder, 0o700);
      assert.equal((await auth.signOut()).status, 'completed');
      assert.equal(existsSync(path), false);
      assert.equal(logouts, 2);
    } finally {
      chmodSync(folder, 0o700);
      rmSync(path, {force: true});
      await (opened.registry ?? opened.instance).dispose();
    }
  });
}

for (const route of ['driver', 'registry']) test(`a refused logout keeps its own failure after an independent SDK logout (${route})`, async () => {
  const path = sdk.getDefaultSdkAuthPath();
  assert(path.startsWith(process.env.HOME + '/'));
  const folder = dirname(path);
  mkdirSync(folder, { recursive: true });
  writeFileSync(path, JSON.stringify({ version: 1, backendUrl: 'https://api2.cursor.sh', apiKey: fakeKey,
    apiKeyExpiresAtMs: Date.now() + 120_000, createdAtMs: Date.now() }));
  let retry: ReturnType<typeof sdk.Cursor.auth.logout> | undefined;
  let armed = false;
  const options: CursorProviderOptions = { credentials: 'harness-login', settingSources: [],
    sdk: async () => ({ ...sdk, Cursor: { ...sdk.Cursor, auth: { ...sdk.Cursor.auth,
      async status() {
        await retry;
        return sdk.Cursor.auth.status();
      },
    } } }),
    onDiagnostic({ reasonCode }) {
      if (!armed || retry || reasonCode !== 'cursor_sdk_unknown_error') return;
      chmodSync(folder, 0o700);
      retry = sdk.Cursor.auth.logout();
      void retry.catch(() => undefined);
    },
  };
  const opened = route === 'driver' ? { instance: await createCursorProviderDriver(options).materialize(definition), registry: undefined }
    : await open(options);
  try {
    const auth = opened.instance.adapter.authentication;
    if (auth.kind !== 'supported' || !auth.signOut) throw new Error('Expected stored login support');
    chmodSync(folder, 0o500);
    armed = true;
    const first = await auth.signOut();
    assert(retry, 'the native refusal triggered an independent logout');
    await retry;
    assert.equal(existsSync(path), false);
    assert.equal(first.status, 'failed');
    assert.equal(first.error?.code, 'cursor_sdk_unknown_error');
  } finally {
    chmodSync(folder, 0o700);
    rmSync(path, { force: true });
    await (opened.registry ?? opened.instance).dispose();
  }
});

for (const mode of ['return before read', 'return after progress', 'caller abort', 'never acquired'] as const) test(
  `the sent SDK login reports once after its application waiter leaves (${mode})`, async () => {
  const polling = Promise.withResolvers<void>();
  const server = createServer((_request, response) => {
    polling.resolve();
    response.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected a loopback TCP listener');
  const previous = process.env.CURSOR_BACKEND_URL;
  process.env.CURSOR_BACKEND_URL = `http://127.0.0.1:${address.port}`;
  const outcomes: string[] = [];
  try {
    const instance = await createCursorProviderDriver({ credentials: 'harness-login', settingSources: [],
      onDiagnostic({ reasonCode, fieldPath }) { if (fieldPath === 'auth.login') outcomes.push(reasonCode); },
    }).materialize(definition);
    try {
      const auth = instance.adapter.authentication;
      if (auth.kind !== 'supported') throw new Error('Expected stored login support');
      const controller = new AbortController();
      const progress = auth.start({ attemptId: 'attempt:poll', flow: 'browser', signal: controller.signal });
      const iterator = mode === 'never acquired' ? undefined : progress[Symbol.asyncIterator]();
      if (mode === 'return after progress') assert.equal((await iterator!.next()).value?.progress.status, 'awaiting_user');
      await polling.promise;
      if (mode === 'caller abort') controller.abort();
      else if (iterator) assert.deepEqual(await iterator.return!(), { done: true, value: undefined });
    } finally { await instance.dispose(); }
    // The departure canceled the attempt Cursor was polling, and its report carries that outcome.
    assert.deepEqual(outcomes, mode === 'never acquired' ? [] : ['cursor_unawaited_call_canceled']);
  } finally {
    if (previous === undefined) delete process.env.CURSOR_BACKEND_URL;
    else process.env.CURSOR_BACKEND_URL = previous;
    server.closeAllConnections();
    server.close();
  }
});
