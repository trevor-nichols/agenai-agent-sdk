// ------------------------------------------------------------------------------------------------
//                loginOutcomes.test.ts - Login receipts belong to the SDK attempt that produced them
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type RequestListener, type ServerResponse } from 'node:http';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Cursor } from '@cursor/sdk';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';
import { createCursorProviderDriver } from '../src/node/index.js';
import { collect, definition, fakeKey, open } from './support.js';
import { installedCursorRelease } from './support/releaseRecords.js';
import { runtimeTerminalReports } from './support/runtimeReader.js';

async function loginServer(t: TestContext, listener: RequestListener) {
  const server = createServer(listener);
  const previous = process.env.CURSOR_BACKEND_URL;
  t.after(async () => {
    if (previous === undefined) delete process.env.CURSOR_BACKEND_URL;
    else process.env.CURSOR_BACKEND_URL = previous;
    await new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
      server.closeAllConnections();
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected a loopback TCP listener');
  process.env.CURSOR_BACKEND_URL = `http://127.0.0.1:${address.port}`;
}

const statuses = (outputs: readonly AgentProviderOutput[]) =>
  outputs.flatMap(output => output.kind === 'authentication' ? [output.progress.status] : []);

function loginProgress(read: IteratorResult<AgentProviderOutput>) {
  assert.equal(read.done, false);
  const output: AgentProviderOutput = read.value;
  assert.equal(output.kind, 'authentication');
  assert.ok(output.progress.providerLoginId);
  return { ...output.progress, providerLoginId: output.progress.providerLoginId };
}

function recordOutcomes(diagnostics: string[]) {
  return { onDiagnostic({ reasonCode, fieldPath }: { reasonCode: string; fieldPath?: string }) {
    if (fieldPath === 'auth.login') diagnostics.push(reasonCode);
  } };
}

async function accountPort(route: 'driver' | 'registry', diagnostics: string[] = []) {
  const options = { credentials: 'harness-login', settingSources: [], ...recordOutcomes(diagnostics) } as const;
  const opened = route === 'registry' ? await open(options)
    : { instance: await createCursorProviderDriver(options).materialize(definition), registry: undefined };
  const auth = opened.instance.adapter.authentication;
  if (auth.kind !== 'supported') throw new Error('Expected stored login support');
  return { auth, dispose: () => (opened.registry ?? opened.instance).dispose() };
}

function mintHandler(t: TestContext, backend: 'current' | 'legacy', attempts = 1) {
  const methods: string[] = [];
  t.after(() => {
    // Earlier peers can start with the key method. Record the exact RPC order for the 1.7 peer.
    if (installedCursorRelease() !== '1.7.0') return;
    if (backend === 'legacy') assert.deepEqual(methods, ['service-token', 'user-key']);
    else assert.deepEqual(methods, Array<string>(attempts).fill('service-token'));
  });
  return (request: IncomingMessage, response: ServerResponse) => {
    if (request.method !== 'POST') {
      response.writeHead(405).end();
      return false;
    }
    switch (request.url) {
      case '/aiserver.v1.DashboardService/CreateServiceToken':
        methods.push('service-token');
        if (backend === 'current') return true;
        // Only an unimplemented method lets the SDK fall back to CreateUserApiKey.
        response.writeHead(501, { 'content-type': 'application/json' })
          .end(JSON.stringify({ code: 'unimplemented', message: 'Service tokens unavailable' }));
        return false;
      case '/aiserver.v1.DashboardService/CreateUserApiKey':
        methods.push('user-key');
        return true;
      case '/aiserver.v1.DashboardService/GetMe':
        response.writeHead(200, { 'content-type': 'application/proto' }).end();
        return false;
    }
    response.writeHead(404).end();
    return false;
  };
}

function sendMintedKey(response: ServerResponse) {
  // Both CreateServiceToken.secret and CreateUserApiKey.api_key are protobuf string field 1.
  const key = Buffer.from(fakeKey);
  response.writeHead(200, { 'content-type': 'application/proto' })
    .end(Buffer.concat([Buffer.from([10, key.length]), key]));
}

async function successfulLogin(t: TestContext, mint: () => void | Promise<void>) {
  const isMintRequest = mintHandler(t, 'legacy');
  await loginServer(t, async (request, response) => {
    if (request.method === 'POST' && request.url === '/auth/poll') {
      response.writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ accessToken: 'fixture-access', refreshToken: 'fixture-refresh' }));
      return;
    }
    if (!isMintRequest(request, response)) return;
    await mint();
    sendMintedKey(response);
  });
}

async function waitForLoginSave() {
  for (let tries = 0; tries < 200; tries++) {
    if ((await Cursor.auth.status()).status === 'logged-in') {
      await delay(25);
      return;
    }
    await delay(5);
  }
  assert.fail('Cursor did not save the fixture key');
}

for (const route of ['driver', 'registry'] as const) {
  test(`a stale cancel cannot stop a login retry with the same application ID (${route})`, { timeout: 10_000 }, async t => {
    const polls = new Set<string>();
    const firstPoll = Promise.withResolvers<void>();
    const secondPoll = Promise.withResolvers<void>();
    await loginServer(t, async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      assert.equal(request.url, '/auth/poll');
      const { uuid } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      polls.add(uuid);
      response.writeHead(404).end('Not found');
      if (polls.size === 1) firstPoll.resolve();
      if (polls.size === 2) secondPoll.resolve();
    });
    const { auth, dispose } = await accountPort(route);
    const attemptId = 'attempt:reuse';
    const start = () => auth.start({ attemptId, flow: 'browser' })[Symbol.asyncIterator]();
    let reader = start();
    try {
      const first = loginProgress(await reader.next());
      await firstPoll.promise;
      const cancel = { attemptId, providerLoginId: first.providerLoginId };
      assert.deepEqual(await auth.cancel(cancel), { status: 'completed' });
      assert.equal(loginProgress(await reader.next()).status, 'canceled');
      assert.equal((await reader.next()).done, true);

      reader = start();
      const second = loginProgress(await reader.next());
      await secondPoll.promise;
      assert.notEqual(second.providerLoginId, first.providerLoginId);
      const stale = await auth.cancel(cancel);
      assert.equal(stale.status, 'failed');
      assert.equal(stale.error?.code, 'cursor_login_unknown');
      assert.deepEqual(await auth.cancel({ attemptId, providerLoginId: second.providerLoginId }), { status: 'completed' });
      const terminal = loginProgress(await reader.next());
      assert.equal(terminal.status, 'canceled');
      assert.equal(terminal.providerLoginId, second.providerLoginId);
    } finally { await reader.return?.(); await dispose(); }
  });

  for (const timing of ['while reading', 'after settlement'] as const) {
    test(`start abort ${timing} accounts for the login result once (${route})`, { timeout: 10_000 }, async t => {
      const controller = new AbortController();
      const mint = Promise.withResolvers<void>();
      await successfulLogin(t, () => {
        if (timing === 'while reading') controller.abort();
        return mint.promise;
      });
      const diagnostics: string[] = [];
      const { auth, dispose } = await accountPort(route, diagnostics);
      const attemptId = `attempt:start-abort:${route}:${timing.replace(' ', '-')}`;
      const reader = auth.start({ attemptId, flow: 'browser', signal: controller.signal })[Symbol.asyncIterator]();
      try {
        assert.equal(loginProgress(await reader.next()).status, 'awaiting_user');
        if (timing === 'while reading') {
          const pending = reader.next();
          mint.resolve();
          assert.equal(loginProgress(await pending).status, 'completed');
          assert.deepEqual(diagnostics, []);
        } else {
          mint.resolve();
          await waitForLoginSave();
          controller.abort();
          assert.deepEqual(diagnostics, ['cursor_unawaited_call_completed']);
        }
        assert.equal((await reader.next()).done, true);
        await delay(25);
        assert.equal(runtimeTerminalReports(attemptId), 0);
      } finally {
        mint.resolve();
        await reader.return?.();
        await dispose();
        await Cursor.auth.logout();
      }
    });
  }
}

test('returning an unread raw login iterator reports its queued success once', { timeout: 10_000 }, async t => {
  await successfulLogin(t, () => {});
  const diagnostics: string[] = [];
  const { auth, dispose } = await accountPort('driver', diagnostics);
  try {
    const stream = auth.start({ attemptId: 'attempt:unread', flow: 'browser' });
    await waitForLoginSave();
    assert.deepEqual(diagnostics, []);
    const reader = stream[Symbol.asyncIterator]();
    assert.equal((await reader.return!()).done, true);
    assert.equal((await reader.return!()).done, true);
    assert.equal((await reader.next()).done, true);
    assert.deepEqual(diagnostics, ['cursor_unawaited_call_completed']);
  } finally { await dispose(); await Cursor.auth.logout(); }
});

test('an unread login owns its mint outcome after the cancel caller aborts', { timeout: 10_000 }, async t => {
  const minting = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<void>();
  await successfulLogin(t, () => { minting.resolve(); return answer.promise; });
  const diagnostics: string[] = [];
  const { auth, dispose } = await accountPort('driver', diagnostics);
  try {
    const attemptId = 'attempt:unread-cancel';
    const progress = auth.start({ attemptId, flow: 'browser' });
    await minting.promise;
    const caller = new AbortController();
    const receipt = auth.cancel({ attemptId, signal: caller.signal });
    caller.abort();
    assert.deepEqual(await receipt, { status: 'accepted' });
    answer.resolve();
    await waitForLoginSave();
    const received = statuses(await collect(progress));
    assert.deepEqual({ received, diagnostics }, { received: ['awaiting_user', 'completed'], diagnostics: [] });
  } finally { answer.resolve(); await dispose(); await Cursor.auth.logout(); }
});

test('parallel raw login reads finish after delivering the terminal output once', { timeout: 10_000 }, async t => {
  const mint = Promise.withResolvers<void>();
  await successfulLogin(t, () => mint.promise);
  const { auth, dispose } = await accountPort('driver');
  const reader = auth.start({ attemptId: 'attempt:parallel', flow: 'browser' })[Symbol.asyncIterator]();
  try {
    assert.equal(loginProgress(await reader.next()).status, 'awaiting_user');
    const first = reader.next();
    const second = reader.next();
    mint.resolve();
    assert.equal(loginProgress(await first).status, 'completed');
    assert.deepEqual(await Promise.race([second, delay(200, 'still waiting')]), { done: true, value: undefined });
  } finally { mint.resolve(); await reader.return?.(); await dispose(); await Cursor.auth.logout(); }
});

for (const route of ['driver', 'registry'] as const) {
  for (const ending of ['cancel', 'refusal', 'cancel during refusal'] as const) {
    test(`a ${ending} keeps its own login receipt after an independent SDK login (${route})`, { timeout: 10_000 }, async t => {
      const polling = Promise.withResolvers<void>();
      const minting = Promise.withResolvers<void>();
      const refuse = Promise.withResolvers<void>();
      let firstId: string | undefined;
      let peerSaved = false;
      let keyRefusals = 0;
      const isMintRequest = mintHandler(t, 'current', ending === 'cancel' ? 1 : 2);
      await loginServer(t, async (request, response) => {
        if (request.method === 'POST' && request.url === '/auth/poll') {
          const chunks: Buffer[] = [];
          for await (const chunk of request) chunks.push(chunk);
          const { uuid } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          firstId ??= uuid;
          if (uuid === firstId && !peerSaved) {
            polling.resolve();
            response.writeHead(404).end('Not found');
            return;
          }
          response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
            accessToken: uuid === firstId ? 'fixture-first-attempt' : 'fixture-independent-attempt',
            refreshToken: 'fixture-refresh',
          }));
          return;
        }
        if (!isMintRequest(request, response)) return;
        if (request.headers.authorization === 'Bearer fixture-first-attempt') {
          minting.resolve();
          if (ending === 'cancel during refusal') await refuse.promise;
          keyRefusals++;
          response.writeHead(403, { 'content-type': 'application/json' })
            .end(JSON.stringify({ code: 'permission_denied', message: 'fixture key refusal' }));
          return;
        }
        if (request.headers.authorization !== 'Bearer fixture-independent-attempt') {
          response.writeHead(401).end();
          return;
        }
        sendMintedKey(response);
      });
      const options = { credentials: 'harness-login', settingSources: [] } as const;
      const opened = route === 'registry' ? await open(options)
        : { instance: await createCursorProviderDriver(options).materialize(definition), registry: undefined };
      try {
        const auth = opened.instance.adapter.authentication;
        if (auth.kind !== 'supported') throw new Error('Expected stored login support');
        const attemptId = 'attempt:independent-peer';
        const progress = collect(auth.start({ attemptId, flow: 'browser' }));
        await polling.promise;
        const peer = await Cursor.auth.login({ openBrowser: false, onLoginUrl() {} });
        assert.equal(peer.apiKey, fakeKey);
        peerSaved = true;
        if (ending === 'cancel during refusal') await minting.promise;
        const cancel = ending === 'refusal' ? undefined : auth.cancel({ attemptId, reason: 'user_requested' });
        refuse.resolve();
        const outputs = await progress;
        const terminal = outputs.findLast(output => output.kind === 'authentication');
        assert.equal(keyRefusals, ending === 'cancel' ? 0 : 1);
        assert.deepEqual(statuses(outputs), ['awaiting_user', ending === 'cancel' ? 'canceled' : 'failed']);
        if (ending !== 'cancel') assert.match(terminal?.progress.error?.message ?? '', /fixture key refusal/u);
        if (cancel !== undefined) assert.deepEqual(await cancel, { status: 'completed' });
        assert.equal((await opened.instance.authenticationState!.read()).status, 'authenticated');
      } finally {
        refuse.resolve();
        await (opened.registry ?? opened.instance).dispose();
        await Cursor.auth.logout();
      }
    });
  }
}

test('a pending login read receives expired without an unawaited diagnostic', { timeout: 10_000 }, async t => {
  const polling = Promise.withResolvers<void>();
  await loginServer(t, (_request, response) => {
    polling.resolve();
    response.writeHead(404).end('Not found');
  });
  const diagnostics: string[] = [];
  const instance = await createCursorProviderDriver({ credentials: 'harness-login', settingSources: [],
    onDiagnostic({ reasonCode, fieldPath }) { if (fieldPath === 'auth.login') diagnostics.push(reasonCode); },
  }).materialize(definition);
  try {
    const auth = instance.adapter.authentication;
    if (auth.kind !== 'supported') throw new Error('Expected stored login support');
    const iterator = auth.start({ attemptId: 'attempt:deadline', flow: 'browser',
      deadlineAt: new Date(Date.now() + 1_500).toISOString() })[Symbol.asyncIterator]();
    assert.equal((await iterator.next()).value?.progress.status, 'awaiting_user');
    await polling.promise;
    assert.equal((await iterator.next()).value?.progress.status, 'expired');
    assert.deepEqual(await iterator.next(), { done: true, value: undefined });
    assert.deepEqual(diagnostics, []);
  } finally { await instance.dispose(); }
});

test('login cancellation joins only the in-flight attempt', { timeout: 10_000 }, async t => {
  const polling = Promise.withResolvers<void>();
  await loginServer(t, (_request, response) => {
    polling.resolve();
    response.writeHead(404).end('Not found');
  });
  const instance = await createCursorProviderDriver({ credentials: 'harness-login', settingSources: [] }).materialize(definition);
  try {
    const auth = instance.adapter.authentication;
    if (auth.kind !== 'supported') throw new Error('Expected stored login support');
    const attemptId = 'attempt:retry';
    const progress = collect(auth.start({ attemptId, flow: 'browser' }));
    await polling.promise;
    assert.deepEqual(await Promise.all([auth.cancel({ attemptId }), auth.cancel({ attemptId })]),
      [{ status: 'completed' }, { status: 'completed' }]);
    assert.deepEqual(statuses(await progress), ['awaiting_user', 'canceled']);
    const later = await auth.cancel({ attemptId });
    assert.equal(later.status, 'failed');
    assert.equal(later.error?.code, 'cursor_login_unknown');
  } finally { await instance.dispose(); }
});
