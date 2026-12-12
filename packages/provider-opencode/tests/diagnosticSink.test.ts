// ------------------------------------------------------------------------------------------------
//                diagnosticSink.test.ts - Review 33 A P1-4: every application callback's promise is observed, the diagnostic sink's included
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { createOpenCodeHarness, OPENCODE_TEST_SESSION_ID, openCodeSelectedConfiguration } from './support/harness.js';
import { RECORDED } from './support/lifecycleScene.js';

const nativeFetch = globalThis.fetch;

test('review 33 A P1-4: an async diagnostic sink that rejects, told of a late creation, leaves no unhandled rejection', { timeout: 15_000 }, async () => {
  const [entered, release, reported] = [Promise.withResolvers<void>(), Promise.withResolvers<void>(), Promise.withResolvers<string | undefined>()];
  const unhandled: unknown[] = [];
  const listener = (reason: unknown) => { unhandled.push(reason); };
  process.on('unhandledRejection', listener);
  const controller = new AbortController();
  const harness = await createOpenCodeHarness(RECORDED, { native: true, options: {
    async onDiagnostic(entry) {
      if (entry.reasonCode !== 'opencode_write_settled_unawaited') return;
      reported.resolve(entry.operation);
      throw new Error("the application's diagnostic sink rejected");
    },
    async fetch(url, init) {
      const answer = await nativeFetch(url, init);
      if (init?.method === 'POST' && new URL(String(url)).pathname === '/api/session') {
        entered.resolve();
        await release.promise;
      }
      return answer;
    },
  } });
  let opening: Promise<unknown> | undefined;
  try {
    opening = Promise.resolve(harness.instance.adapter.createSession({ sessionId: OPENCODE_TEST_SESSION_ID, workingDirectory: harness.workspace,
      configuration: openCodeSelectedConfiguration(), signal: controller.signal, onBindingCreated() {} })).catch(() => undefined);
    await entered.promise;
    controller.abort();
    await opening;
    release.resolve();
    assert.equal(await reported.promise, 'session.create');
    await delay(50);
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', listener);
    release.resolve();
    await opening;
    await harness.dispose();
  }
});
