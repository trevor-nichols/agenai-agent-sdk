// ------------------------------------------------------------------------------------------------
//                accountQuotaObservation.test.ts - Provider helper behavior
// ------------------------------------------------------------------------------------------------


import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import test from 'node:test';

import type { AccountQuotaNativeRead } from '../../src/node/index.js';
import { AUTHORITY, createTestObservation, deferred, quotaQuery, validValue } from '../fixtures/accountQuota.js';

test('a credential authority failure replaces and clears the prior source', async (t) => {
  const observation = createTestObservation();
  t.after(() => observation.dispose());

  const baseline = await quotaQuery(observation.port);
  assert.equal(baseline.state, 'available');
  assert.equal(observation.nativeReadCount, 1);

  const authorityFailure = new Error('protected credential authority unavailable');
  observation.setAuthorityError(authorityFailure);
  const failed = await quotaQuery(observation.port);

  assert.equal(failed.state, 'temporarily_unavailable');
  assert.notEqual(failed.sourceId, baseline.sourceId);
  assert.equal('windows' in failed, false);
  assert.equal(observation.nativeReadCount, 1);

  observation.setAuthorityError(null);
  const recovered = await quotaQuery(observation.port);
  assert.equal(recovered.state, 'available');
  assert.notEqual(recovered.sourceId, baseline.sourceId);
  assert.notEqual(recovered.sourceId, failed.sourceId);
});

test('authentication invalidation prevents a late read from restoring the old source', async (t) => {
  const started = deferred<AbortSignal>();
  const lateRead = deferred<AccountQuotaNativeRead>();
  const observation = createTestObservation({
    readNative: async (signal) => {
      started.resolve(signal);
      return lateRead.promise;
    },
  });
  t.after(() => observation.dispose());

  const operation = quotaQuery(observation.port);
  const nativeSignal = await started.promise;

  const signal = new AbortController();
  const port = observation.port;
  const iterator = port.kind === 'query_and_observe'
    ? port.observe({ signal: signal.signal })[Symbol.asyncIterator]()
    : null;
  assert.ok(iterator);
  const invalidated = iterator.next();
  observation.invalidate();
  assert.equal(nativeSignal.aborted, true);

  const authRequired = await invalidated;
  assert.equal(authRequired.value?.state, 'authentication_required');

  lateRead.resolve({ kind: 'value', value: validValue('late-old-read') });
  await assert.rejects(operation, { name: 'AbortError' });
  assert.equal(observation.normalizers.reduce((count, normalizer) => count + normalizer.readApplications(), 0), 0);

  await iterator.return?.();
});

test('a stale process push is discarded when protected credentials are replaced', async (t) => {
  const observation = createTestObservation();
  t.after(() => observation.dispose());

  const baseline = await quotaQuery(observation.port);
  assert.equal(baseline.state, 'available');
  const oldProcessPush = observation.captureObservationHandler();
  const replacement = Object.freeze({
    ...AUTHORITY,
    inode: AUTHORITY.inode + 1,
    contentDigest: 'b'.repeat(64),
  });

  const port = observation.port;
  assert.equal(port.kind, 'query_and_observe');
  if (port.kind !== 'query_and_observe') throw new Error('Expected observation port.');
  const signal = new AbortController();
  const iterator = port.observe({ signal: signal.signal })[Symbol.asyncIterator]();
  assert.equal((await iterator.next()).value?.sourceId, baseline.sourceId);
  observation.setAuthority(replacement);

  oldProcessPush({ kind: 'valid', marker: 'stale-old-process-push' });
  const stale = await iterator.next();
  assert.equal(stale.value?.state, 'temporarily_unavailable');
  assert.equal(observation.normalizers.reduce((count, normalizer) => count + normalizer.observationApplications(), 0), 0);

  const currentProcessPush = observation.captureObservationHandler();
  currentProcessPush({ kind: 'valid', marker: 'current-process-push' });
  const fresh = await iterator.next();
  assert.equal(fresh.value?.state, 'available');
  if (fresh.value?.state === 'available') {
    assert.equal(fresh.value.accountLabel, 'current-process-push');
  }
  await iterator.return?.();
});

test('reads are single-flight, caller abort releases the slot, and disposal cancels native work', async (t) => {
  const firstStarted = deferred<AbortSignal>();
  let readCount = 0;
  const observation = createTestObservation({
    readNative: (signal) => {
      readCount += 1;
      if (readCount > 1) return Promise.resolve({ kind: 'value', value: validValue('after-abort') });
      firstStarted.resolve(signal);
      return new Promise<AccountQuotaNativeRead>((resolve, reject) => {
        const abort = () => reject(signal.reason ?? new DOMException('quota read aborted', 'AbortError'));
        signal.addEventListener('abort', abort, { once: true });
      });
    },
  });
  const caller = new AbortController();
  const operation = quotaQuery(observation.port, caller.signal);
  await firstStarted.promise;
  assert.throws(
    () => quotaQuery(observation.port),
    /account quota read is already active/u,
  );

  const callerReason = new Error('caller canceled quota read');
  caller.abort(callerReason);
  await assert.rejects(operation, (error: unknown) => error === callerReason);
  assert.equal((await quotaQuery(observation.port)).state, 'available');
  await observation.dispose();

  const disposalStarted = deferred<AbortSignal>();
  const disposable = createTestObservation({
    readNative: (signal) => {
      disposalStarted.resolve(signal);
      return new Promise<AccountQuotaNativeRead>((resolve, reject) => {
        const abort = () => reject(signal.reason ?? new DOMException('quota disposed', 'AbortError'));
        signal.addEventListener('abort', abort, { once: true });
      });
    },
  });
  t.after(() => disposable.dispose());
  const pending = quotaQuery(disposable.port);
  const nativeSignal = await disposalStarted.promise;
  const disposed = disposable.dispose();
  assert.equal(nativeSignal.aborted, true);
  await disposed;
  await assert.rejects(pending);
});

test('subscriber capacity is bounded and abort or disposal releases waiting iterators', async (t) => {
  const observation = createTestObservation();
  t.after(() => observation.dispose());
  const baseline = await quotaQuery(observation.port);
  assert.equal(baseline.state, 'available');
  const port = observation.port;
  assert.equal(port.kind, 'query_and_observe');
  if (port.kind !== 'query_and_observe') throw new Error('Expected observation port.');

  const controllers = Array.from({ length: 8 }, () => new AbortController());
  const iterators = controllers.map((controller) =>
    port.observe({ signal: controller.signal })[Symbol.asyncIterator]());
  for (const iterator of iterators) {
    assert.equal((await iterator.next()).value?.sourceId, baseline.sourceId);
  }
  const ninthController = new AbortController();
  const ninth = port.observe({ signal: ninthController.signal })[Symbol.asyncIterator]();
  await assert.rejects(ninth.next(), /capacity exceeded/u);

  controllers[0]?.abort(new Error('subscriber stopped'));
  assert.equal(getEventListeners(controllers[0]!.signal, 'abort').length, 0);
  assert.equal((await ninth.next()).value?.sourceId, baseline.sourceId);

  for (const controller of controllers.slice(1)) controller.abort();
  ninthController.abort();
  const disposalController = new AbortController();
  const disposalIterator = port.observe({ signal: disposalController.signal })[Symbol.asyncIterator]();
  assert.equal((await disposalIterator.next()).value?.sourceId, baseline.sourceId);
  const waiting = disposalIterator.next();
  await observation.dispose();
  assert.deepEqual(await waiting, { done: true, value: undefined });
  assert.equal(getEventListeners(disposalController.signal, 'abort').length, 0);
});

test('malformed observation becomes temporary while a later native read remains independent', async (t) => {
  const observation = createTestObservation();
  t.after(() => observation.dispose());
  const baseline = await quotaQuery(observation.port);
  assert.equal(baseline.state, 'available');

  const handler = observation.captureObservationHandler();
  const port = observation.port;
  assert.equal(port.kind, 'query_and_observe');
  if (port.kind !== 'query_and_observe') throw new Error('Expected observation port.');
  const signal = new AbortController();
  const iterator = port.observe({ signal: signal.signal })[Symbol.asyncIterator]();
  assert.equal((await iterator.next()).value?.state, 'available');

  assert.doesNotThrow(() => handler({
    kind: 'malformed',
    privateNativeSentinel: 'must-not-cross-the-boundary',
  }));
  const temporary = await iterator.next();
  assert.equal(temporary.value?.state, 'temporarily_unavailable');
  assert.equal(JSON.stringify(temporary.value).includes('privateNativeSentinel'), false);

  const recovered = await quotaQuery(observation.port);
  assert.equal(recovered.state, 'available');
  if (recovered.state === 'available') assert.equal(recovered.accountLabel, 'native-read');
  await iterator.return?.();
});

test('a new observer after authentication invalidation cannot replay the previous terminal auth state', async (t) => {
  const observation = createTestObservation();
  t.after(() => observation.dispose());
  const baseline = await quotaQuery(observation.port);
  observation.invalidate();
  const port = observation.port;
  assert.equal(port.kind, 'query_and_observe');
  if (port.kind !== 'query_and_observe') throw new Error('Expected observation port.');
  const signal = new AbortController();
  const iterator = port.observe({ signal: signal.signal })[Symbol.asyncIterator]();
  const replaced = await iterator.next();
  assert.equal(replaced.value?.state, 'temporarily_unavailable');
  assert.notEqual(replaced.value?.sourceId, baseline.sourceId);
  const next = iterator.next();
  observation.captureObservationHandler()(validValue('new-auth-generation'));
  const result = await next;
  assert.equal(result.value?.state, 'available');
  assert.notEqual(result.value?.sourceId, baseline.sourceId);
  await iterator.return?.();
});
