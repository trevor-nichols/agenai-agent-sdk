// ------------------------------------------------------------------------------------------------
//                writeAbortStages.test.ts - Review 33 A P1-1: an opening's and a selection's caller abort at every stage ends its wait at once
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { createOpenCodeHarness, OPENCODE_TEST_SESSION_ID, openCodeSelectedConfiguration, until } from './support/harness.js';
import { RECORDED, SESSION_PATH } from './support/lifecycleScene.js';
import { nativeFetch, outcomeOf, routeOf, selectTriage } from './support/writeScene.js';

const limits = { serverStartTimeoutMs: 1800, requestTimeoutMs: 1100, closeTimeoutMs: 800, disposeTimeoutMs: 1500, terminationGraceMs: 100 };
const held = (phase: string) => ['catalog', 'subscribe', 'response-body', 'session-read', 'read-after-ack'].includes(phase);
/** Node's HTTP client channels showing a request past its write: its headers sent, its answer begun, or its failure. */
const WRITTEN = ['undici:client:sendHeaders', 'undici:request:headers', 'undici:request:error'];

for (const phase of ['pre-aborted', 'catalog', 'subscribe', 'before-dispatch', 'binding', 'response-body']) {
  test(`an opening aborted at ${phase} answers its caller at once`, { timeout: 12_000 }, async () => {
    const source = new AbortController();
    const [entered, release, canceled] = [Promise.withResolvers<void>(), Promise.withResolvers<void>(), Promise.withResolvers<boolean>()];
    let [writes, bindings, holding] = [0, 0, false];
    const harness = await createOpenCodeHarness(RECORDED, { native: true, options: {
      limits,
      ...(phase === 'before-dispatch' ? { sessionMarker: { write() { source.abort(); return {}; }, check() {} } } : {}),
      async fetch(url, init) {
        const route = routeOf(url, init);
        if (route === 'POST /api/session') writes += 1;
        if (!holding && ((phase === 'catalog' && route === 'GET /api/agent') || (phase === 'subscribe' && route === 'GET /api/event'))) {
          holding = true;
          entered.resolve();
          await release.promise;
          // The opening's server is stopping by now; a request first sent to it here would be the test's, not the provider's.
          throw new DOMException('The test released this request after its opening was answered.', 'AbortError');
        }
        const reply = await nativeFetch(url, init);
        if (phase !== 'response-body' || route !== 'POST /api/session') return reply;
        const body = new Uint8Array(await reply.arrayBuffer());
        return new Response(new ReadableStream({
          async pull(controller) {
            entered.resolve();
            await release.promise;
            if (await Promise.race([canceled.promise, Promise.resolve(false)])) return;
            try { controller.enqueue(body); controller.close(); } catch { /* canceled meanwhile */ }
          },
          cancel() { canceled.resolve(true); },
        }), { status: reply.status, headers: reply.headers });
      },
    } });
    let wait: Promise<string> | undefined;
    try {
      if (phase === 'pre-aborted') source.abort();
      wait = outcomeOf(harness.instance.adapter.createSession({ sessionId: OPENCODE_TEST_SESSION_ID, workingDirectory: harness.workspace,
        configuration: openCodeSelectedConfiguration(), signal: source.signal, onBindingCreated() {
          bindings += 1;
          if (phase === 'binding') source.abort();
        } }));
      if (held(phase)) {
        assert.equal(await Promise.race([entered.promise.then(() => 'entered'), delay(3000, 'not reached')]), 'entered');
        source.abort();
      }
      // Answered while the held step still holds: nothing is released before the caller's answer (review 34 A: no time window).
      const after = await wait;
      release.resolve();
      await wait;
      assert.deepEqual({ answered: !['pending', 'resolved'].includes(after), bindings, writes },
        { answered: true, bindings: phase === 'binding' ? 1 : 0, writes: ['binding', 'response-body'].includes(phase) ? 1 : 0 }, after);
    } finally {
      release.resolve();
      await wait;
      await harness.dispose();
    }
  });
}

// Node's HTTP client throws, uncaught, writing a request to a socket its server already reset (`setTypeOfService`).
test('an opening aborted at catalog stops its server only once every request sent to it was written', { timeout: 12_000 }, async () => {
  const source = new AbortController();
  const [entered, release] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const [created, written] = [new Map<object, number>(), new Map<object, number>()];
  let [holding, stoppedAt] = [false, Number.POSITIVE_INFINITY];
  const onCreated = (message: unknown) => { created.set((message as { request: object }).request, performance.now()); };
  const onWritten = (message: unknown) => {
    const { request } = message as { request: object };
    if (!written.has(request)) written.set(request, performance.now());
  };
  const signal = process.kill;
  process.kill = (pid: number, kill?: string | number) => {
    if (source.signal.aborted && pid < 0 && kill !== 0) stoppedAt = Math.min(stoppedAt, performance.now());
    return signal.call(process, pid, kill);
  };
  subscribe('undici:request:create', onCreated);
  for (const name of WRITTEN) subscribe(name, onWritten);
  const harness = await createOpenCodeHarness(RECORDED, { native: true, options: { limits,
    fetch(url, init) {
      const reply = nativeFetch(url, init);
      // The caller leaves as the catalog read is handed to Node, before its connection can be written.
      if (!holding && routeOf(url, init) === 'GET /api/agent') {
        holding = true;
        source.abort();
        entered.resolve();
      }
      return reply;
    },
  } });
  let wait: Promise<string> | undefined;
  try {
    wait = outcomeOf(harness.instance.adapter.createSession({ sessionId: OPENCODE_TEST_SESSION_ID, workingDirectory: harness.workspace,
      configuration: openCodeSelectedConfiguration(), signal: source.signal, onBindingCreated() {} }));
    await entered.promise;
    await wait;
    await until(() => stoppedAt < Number.POSITIVE_INFINITY, 'the opening\'s server to be stopped');
    const late = [...created].filter(([request, at]) => at < stoppedAt && !((written.get(request) ?? Number.POSITIVE_INFINITY) <= stoppedAt));
    assert.deepEqual({ sent: created.size > 0, late: late.length }, { sent: true, late: 0 });
  } finally {
    release.resolve();
    await wait;
    await harness.dispose();
    unsubscribe('undici:request:create', onCreated);
    for (const name of WRITTEN) unsubscribe(name, onWritten);
    process.kill = signal;
  }
});

for (const phase of ['pre-aborted', 'start-callback', 'catalog', 'session-read', 'read-after-ack']) {
  test(`a selection aborted at ${phase} answers its caller at once`, { timeout: 12_000 }, async () => {
    const source = new AbortController();
    const [entered, release] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    let [armed, writes] = [false, 0];
    const harness = await createOpenCodeHarness(RECORDED, { native: true, options: {
      limits,
      async fetch(url, init) {
        const route = routeOf(url, init);
        if (route === `POST ${SESSION_PATH}/agent`) writes += 1;
        const gate = (phase === 'catalog' && route === 'GET /api/agent')
          || (((phase === 'session-read' && writes === 0) || (phase === 'read-after-ack' && writes > 0)) && route === `GET ${SESSION_PATH}`);
        if (armed && gate) {
          armed = false;
          entered.resolve();
          await release.promise;
        }
        return nativeFetch(url, init);
      },
    } });
    let wait: Promise<string> | undefined;
    try {
      const session = await harness.resumeSession();
      armed = true;
      if (phase === 'pre-aborted') source.abort();
      const selection = (session as unknown as { configuration: { applyConfigurationSelection(input: unknown): Promise<unknown> } }).configuration;
      wait = phase === 'start-callback'
        ? outcomeOf(selection.applyConfigurationSelection({ signal: source.signal, onProviderExecutionStarted() { source.abort(); },
          selection: { key: 'agent', expectedCatalogRevision: 1, expectedFieldRevision: 1, value: { fieldKind: 'single_select', optionId: 'triage' } } }))
        : outcomeOf(selectTriage(session, source.signal));
      if (held(phase)) {
        assert.equal(await Promise.race([entered.promise.then(() => 'entered'), delay(3000, 'not reached')]), 'entered');
        source.abort();
      }
      // Answered while the held step still holds: nothing is released before the caller's answer (review 34 A: no time window).
      const after = await wait;
      release.resolve();
      await wait;
      assert.deepEqual({ answered: after !== 'pending', writes }, { answered: true, writes: phase === 'read-after-ack' ? 1 : 0 }, after);
    } finally {
      release.resolve();
      await wait;
      await harness.dispose();
    }
  });
}
