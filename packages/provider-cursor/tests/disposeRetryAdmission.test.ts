// ------------------------------------------------------------------------------------------------
//                disposeRetryAdmission.test.ts - Disposal joins a user's close retry admitted after its own attempt failed
// ------------------------------------------------------------------------------------------------
// Adopted from reviews 42 A and 43 C: disposal stays pending while a user's close retry, admitted
// after disposal's own close attempt failed, is outstanding, and then returns what it owes.
import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createCursorProviderDriver } from '../src/node/index.js';
import { createScriptedCursorSdk } from '../src/testing/index.js';
import { definition, fakeKey, sessionInput } from './support.js';
import { compatibility } from './support/recordings.js';

const outcome = (work: Promise<unknown>) => work.then((value) => ({ value }), (error: unknown) => ({ error: String(error) }));

for (const failures of [1, 2]) {
  test(`disposal joins a fresh close retry admitted after its first attempt fails (${failures} failures)`,
    { timeout: 5000 }, async () => {
      const sdk = createScriptedCursorSdk(compatibility);
      const holdSecondSession = Promise.withResolvers<void>();
      const holdRetry = Promise.withResolvers<void>();
      const firstEntered = Promise.withResolvers<void>();
      const secondEntered = Promise.withResolvers<void>();
      const retryEntered = Promise.withResolvers<void>();
      let opens = 0;
      let closes = 0;
      const driver = createCursorProviderDriver({
        settingSources: [], credentials: { apiKey: fakeKey },
        sdk: async () => ({ ...sdk, Agent: { ...sdk.Agent, async create(options) {
          const ordinal = ++opens;
          const agent = await sdk.Agent.create(options);
          return { ...agent, async [Symbol.asyncDispose]() {
            if (ordinal === 2) {
              secondEntered.resolve();
              await holdSecondSession.promise;
            } else {
              const attempt = ++closes;
              if (attempt === 1) firstEntered.resolve();
              if (attempt === 2) {
                retryEntered.resolve();
                await holdRetry.promise;
              }
              if (attempt <= failures) throw new Error(`close failure ${attempt}`);
            }
            await agent[Symbol.asyncDispose]();
          } };
        } } }),
      });
      const instance = await driver.materialize(definition);
      try {
        const first = await instance.adapter.createSession(sessionInput);
        await instance.adapter.createSession(sessionInput);
        const disposal = Promise.resolve(instance.dispose());
        let disposalState = 'pending';
        void disposal.then(() => { disposalState = 'resolved'; }, () => { disposalState = 'rejected'; });
        await firstEntered.promise;
        await secondEntered.promise;
        const joined = await outcome(Promise.resolve(first.close({ reason: 'other' })));
        assert.ok('error' in joined ? /close failure 1/u.test(joined.error) : (joined.value as { cleanup?: string }).cleanup === 'owed',
          `the joined close reports the failure: ${JSON.stringify(joined)}`);
        const retry = Promise.resolve(first.close({ reason: 'shutdown' }));
        void retry.catch(() => undefined);
        await retryEntered.promise;
        holdSecondSession.resolve();
        for (let round = 0; round < 10; round++) await setImmediate();
        const whileRetryIsOutstanding = disposalState;
        holdRetry.resolve();
        // One close failure leaves the retry and disposal nothing to owe; a second leaves the retry
        // owing, and disposal with it, until a later disposal completes.
        const owed = { value: { cleanup: failures === 1 ? 'completed' : 'owed' } };
        assert.deepEqual([await outcome(retry), await outcome(disposal)], [owed, owed]);
        assert.equal(whileRetryIsOutstanding, 'pending');
      } finally {
        holdRetry.resolve();
        holdSecondSession.resolve();
        assert.deepEqual(await instance.dispose(), { cleanup: 'completed' });
      }
    });
}
