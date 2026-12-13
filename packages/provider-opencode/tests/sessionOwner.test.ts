// ------------------------------------------------------------------------------------------------
// sessionOwner.test.ts - The session owner's close as its callers see it - node:test
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { OpenCodeWriteCallers } from '../src/node/joinedCalls.js';
import { createOpenCodeSessionOwner, OpenCodeProviderSessionError } from '../src/node/sessionOwner.js';
import { createOpenCodeHttpClient } from '../src/node/transport/client.js';

const runtime = {
  ensureStarted: async () => assert.fail('no server acquisition expected'),
  owed: () => ({ operations: [], settled: Promise.resolve() }),
  cleanupWrites: new OpenCodeWriteCallers(),
  observeCleanup: () => Object.assign(() => undefined, { depart: () => undefined, receive: () => undefined }),
};
const owner = (deadlineMs?: number) => createOpenCodeSessionOwner({ runtime, nativeSessionId: 'ses_owner', ...(deadlineMs ? { deadlineMs } : {}) });
const work = (run: () => Promise<void>) => () => ({ done: run(), expired: () => undefined });

test('close asked again from the abort listener of work close revokes joins that attempt, its body run once', async () => {
  const session = owner();
  let bodies = 0;
  let inner: Promise<void> | undefined;
  const body = work(async () => { bodies += 1; });
  const turn = session.reserve('turn');
  turn.signal.addEventListener('abort', () => { inner = session.close(body, 'again'); }, { once: true });
  const outer = session.close(body, 'first');
  assert.equal(inner, outer);
  await outer;
  assert.equal(bodies, 1);
});

test('close spares work already sent, refuses a write after it, and admits close\'s own', async () => {
  const session = owner();
  const sent = session.reserve('turn');
  const unsent = session.reserve('control');
  session.authorize(sent);
  const closing = session.close(work(async () => {
    assert.equal(sent.signal.aborted, false);
    assert.equal(unsent.signal.aborted, true);
    assert.throws(() => session.authorize(sent), OpenCodeProviderSessionError);
    session.authorize('close');
  }), 'closing');
  assert.throws(() => session.reserve('read'), OpenCodeProviderSessionError);
  await closing;
});

test('a close asked again while close\'s work still runs past its deadline joins it, and one asked once it ended resolves at once, close\'s body run once', async () => {
  const session = owner(50);
  let bodies = 0;
  const finished = Promise.withResolvers<void>();
  const body = () => {
    bodies += 1;
    return { done: finished.promise, expired: () => { throw new Error('not confirmed by the deadline'); } };
  };
  await assert.rejects(session.close(body, 'first'), { message: 'not confirmed by the deadline' });
  const joined = session.close(body, 'again');
  finished.resolve();
  await joined;
  assert.equal(bodies, 1, 'the retry joined the work still running');
  await session.close(body, 'once more');
  assert.equal(bodies, 1);
});

test('close still waits for the exchange after an abort, and a reset leaves the write owed', async () => {
  const session = owner();
  const exchange = Promise.withResolvers<Response>();
  const exited = Promise.withResolvers<void>();
  const client = createOpenCodeHttpClient({ origin: 'http://127.0.0.1:4096', directory: '/workspace',
    fetch: () => exchange.promise, ended: () => exited.promise });
  const operation = session.reserve('operation');
  const written = session.gated(operation, client).request({ operation: 'session.revert.commit', method: 'POST', path: '/revert', signal: operation.signal });
  session.stop(operation, 'stopped');
  await assert.rejects(written, { category: 'canceled' });
  const receipt = session.settleReceipts().then(() => 'settled');
  assert.equal(await Promise.race([receipt, new Promise((resolve) => setImmediate(resolve, 'pending'))]), 'pending');
  exchange.reject(new TypeError('connection reset'));
  assert.equal(await receipt, 'settled');
  assert.deepEqual(client.owed().operations, ['session.revert.commit']);
  exited.resolve();
  await client.owed().settled;
  assert.deepEqual(client.owed().operations, []);
});

test('a close asked after close\'s work ended past a failed attempt resolves at once, its body not run again', async () => {
  const session = owner(50);
  let bodies = 0;
  const finished = Promise.withResolvers<void>();
  const body = () => {
    bodies += 1;
    return { done: finished.promise, expired: () => { throw new Error('not confirmed by the deadline'); } };
  };
  await assert.rejects(session.close(body, 'first'), { message: 'not confirmed by the deadline' });
  finished.resolve();
  await new Promise((resolve) => setTimeout(resolve, 10));
  await session.close(body, 'after it ended');
  assert.equal(bodies, 1);
});
