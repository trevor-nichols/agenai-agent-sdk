import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createOpenCodeAttachHarness } from './support/attachHarness.ts';
import { openCodeSyntheticTurn, openCodeTurn, OPENCODE_TEST_SESSION } from './support/harness.ts';
import { RECORDED, SESSION_PATH } from './support/lifecycleScene.ts';
import { nativeFetch, outcomeOf, routeOf } from './support/writeScene.ts';

const limits = { serverStartTimeoutMs: 1200, requestTimeoutMs: 1000, closeTimeoutMs: 2000, disposeTimeoutMs: 2700 };
const pending = (result) => Promise.race([result, delay(170, 'pending')]);

for (const mode of ['before-dispatch', 'at-dispatch', 'both-depart', 'after-dispatch', 'disposal-joins', 'internal-first']) {
  test(`joined interrupt wait is owned independently (${mode})`, { timeout: 12000 }, async () => {
    const delivered = Promise.withResolvers();
    const held = Promise.withResolvers();
    const release = Promise.withResolvers();
    const diagnostic = Promise.withResolvers();
    const late = [];
    let sends = 0;
    const joinedCaller = new AbortController();
    const events = openCodeSyntheticTurn([]);
    events[events.length - 1] = { gate: 'interrupt', event: { type: 'session.execution.interrupted', data: { sessionID: OPENCODE_TEST_SESSION } } };
    const peer = await createOpenCodeAttachHarness({ ...RECORDED, events: [events], interruptSettleMs: 1100 });
    const options = {
      limits,
      onDiagnostic({ reasonCode, operation, outcome }) {
        if (reasonCode !== 'opencode_write_settled_unawaited' || operation !== 'session.interrupt') return;
        late.push(outcome);
        diagnostic.resolve();
      },
      async fetch(url, init) {
        if (mode === 'at-dispatch' && routeOf(url, init) === 'POST ' + SESSION_PATH + '/interrupt' && sends === 0) {
          joinedCaller.abort();
          joinedCaller.abort();
        }
        const response = await nativeFetch(url, init);
        if (routeOf(url, init) === 'GET /api/event') {
          const decoder = new TextDecoder();
          let text = '';
          return new Response(response.body.pipeThrough(new TransformStream({
            transform(chunk, controller) {
              text += decoder.decode(chunk, { stream: true });
              controller.enqueue(chunk);
              if (text.includes('session.inbox.delivered')) delivered.resolve();
            },
          })), { status: response.status, headers: response.headers });
        }
        if (routeOf(url, init) === 'POST ' + SESSION_PATH + '/interrupt' && ++sends === 1) {
          held.resolve();
          await release.promise;
        }
        return response;
      },
    };
    // Raw materialized driver keeps the provider's own control results observable.
    const { openCodeTestDriver } = await import('./support/openCodeDriver.ts');
    const { OPENCODE_PROVIDER_KEY } = await import('../src/index.ts');
    const { OPENCODE_TEST_INSTANCE, OPENCODE_TEST_SESSION_ID, openCodeSelectedConfiguration } = await import('./support/harness.ts');
    const instance = await openCodeTestDriver(options).materialize({ providerKey: OPENCODE_PROVIDER_KEY, instanceId: OPENCODE_TEST_INSTANCE,
      driverConfiguration: { server: { kind: 'attach', url: peer.server().url } } });
    try {
      const session = await instance.adapter.resumption.resumeSession({ sessionId: OPENCODE_TEST_SESSION_ID, workingDirectory: peer.workspace,
        configuration: openCodeSelectedConfiguration(), binding: { conversationId: OPENCODE_TEST_SESSION } });
      const command = openCodeTurn('Observe');
      const output = session.startTurn(command).outputs[Symbol.asyncIterator]();
      await output.next();
      await delivered.promise;
      await new Promise((resolve) => setImmediate(resolve));
      const [a, b] = [new AbortController(), joinedCaller];
      const interrupt = (signal) => outcomeOf(session.interruption.interruptTurn({ turnId: command.turnId, signal, reason: 'stop' }));
      if (mode === 'before-dispatch') {
        a.abort();
        const lost = interrupt(a.signal);
        const survivor = interrupt(b.signal);
        const before = await pending(survivor);
        release.resolve();
        await Promise.all([lost, survivor]);
        await output.return();
        assert.equal(sends, 1);
        assert.equal(before, 'pending', 'the un-aborted caller shared the pre-aborted attempt');
        return;
      }
      const first = mode === 'internal-first' ? outcomeOf(output.return()) : interrupt(a.signal);
      const secondAtSend = mode === 'at-dispatch' ? interrupt(b.signal) : undefined;
      await held.promise;
      const second = secondAtSend ?? interrupt(b.signal);
      await new Promise((resolve) => setImmediate(resolve));
      b.abort();
      b.abort();
      const afterB = await pending(second);
      const beforeA = await Promise.race([first, Promise.resolve('pending')]);
      const closing = mode === 'after-dispatch' ? outcomeOf(session.close({ reason: 'shutdown' }))
        : mode === 'disposal-joins' ? outcomeOf(instance.dispose()) : Promise.resolve();
      if (mode !== 'internal-first') {
        a.abort();
        a.abort();
      }
      const afterA = mode !== 'internal-first' ? await pending(first) : 'internal';
      release.resolve();
      const reported = await pending(diagnostic.promise.then(() => 'reported'));
      await Promise.all([first, second, closing]);
      await output.return();
      assert.equal(sends, 1);
      // The joined caller left before any close or disposal joined the interrupt, so it keeps its one report though close
      // or disposal joins afterwards and the first caller leaves after that (the 10:25 ruling and its 10:55 clarification).
      assert.deepEqual({ afterB, beforeA, afterA, reported, late }, { afterB: 'accepted',
        beforeA: mode === 'internal-first' ? 'resolved' : 'pending',
        afterA: mode !== 'internal-first' ? 'accepted' : 'internal', reported: 'reported', late: ['answered'] });
    } finally {
      release.resolve();
      await instance.dispose().catch(() => undefined);
      await peer.dispose().catch(() => undefined);
    }
  });
}
