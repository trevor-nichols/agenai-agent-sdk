import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test, { after } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import type { OpenCodeDiagnostic } from '../src/node/index.js';
import { readOpenCodeRecording, openCodeRecordingPath } from '../src/testing/index.js';
import { createOpenCodeAttachHarness } from './support/attachHarness.js';
import { createOpenCodeHarness, OPENCODE_TEST_SESSION, openCodeTurn, until } from './support/harness.js';
import { direct, fetchGate, RECORDED, selection, writes } from './support/lifecycleScene.js';

const recorded = readOpenCodeRecording('native-turn');
const delivered = recorded.findIndex(({ event }) => event.type === 'session.inbox.delivered');
const interrupt = readOpenCodeRecording('nested-subagents-interrupt')
  .find(({ event }) => event.type === 'session.execution.interrupted' && event.data.sessionID === OPENCODE_TEST_SESSION);
assert.ok(delivered >= 0 && interrupt);
const scene = { ...RECORDED, events: [[...recorded.slice(1, delivered + 1), { ...interrupt, gate: 'interrupt' }]] };
const interruptPath = /\/interrupt$/u;
const noOutput = { done: true, value: undefined };
const waiting = Symbol('the reader is still waiting');
// A wait here can hold nothing of this process open, and Node 22's runner ends a file whose test waits on it alone.
const holding = setInterval(() => undefined, 1_000);
after(() => clearInterval(holding));
const soon = <T>(work: Promise<T>) => Promise.race([work, delay(500, waiting, { ref: false })]);
const result = <T>(work: Promise<T>) => work.catch((error: unknown) => error);

for (const raw of [true, false]) {
  const route = raw ? 'raw' : 'registry';
  for (const action of ['return', 'throw', 'abort'] as const) {
    test(`${route} turn reader ${action} leaves a pending pull and starts native cleanup`, { timeout: 12_000 }, async () => {
      const gate = fetchGate((path, method) => method === 'POST' && interruptPath.test(path));
      const open = raw ? () => direct('attached', scene, { fetch: gate.fetch }) : () => createOpenCodeAttachHarness(scene, { options: { fetch: gate.fetch } });
      const harness = await open();
      const caller = new AbortController();
      const failure = new DOMException('Application stopped reading', 'AbortError');
      try {
        const session = await harness.resumeSession();
        const reader = session.startTurn({ ...openCodeTurn('Observe the workspace'), signal: caller.signal }).outputs[Symbol.asyncIterator]();
        assert.equal((await reader.next()).done, false);
        await until(() => harness.requests().some(({ kind }) => kind === 'delivered'), 'the recorded prompt was delivered');
        const pending = result(Promise.resolve(reader.next()));
        gate.arm();
        if (action === 'return') assert.deepEqual(await soon(Promise.resolve(reader.return!())), noOutput);
        if (action === 'throw') {
          const thrown = await soon(result(Promise.resolve(reader.throw!(failure))));
          assert.equal(thrown, failure);
        }
        if (action === 'abort') caller.abort(failure);
        const pull = await soon(pending);
        if (action === 'abort') assert.equal(pull, failure);
        else assert.deepEqual(pull, noOutput);
        const after = await soon(result(Promise.resolve(reader.next())));
        if (action === 'abort') {
          if (after instanceof Error) assert.equal(after.name, 'AbortError');
          else assert.deepEqual(after, noOutput);
        } else assert.deepEqual(after, noOutput);
        assert.equal(await soon(gate.entered), undefined, 'native interrupt begins before close');
        const closing = result(Promise.resolve(session.close({ reason: 'shutdown' })));
        assert.equal(await soon(closing), waiting);
        gate.release();
        assert.ok(!(await closing instanceof Error));
        assert.equal(writes(harness, interruptPath).length, 1);
      } finally {
        gate.release();
        await harness.dispose();
      }
    });
  }

  test(`${route} pull after a native diagnostic abort cannot deliver buffered turn output`, { timeout: 12_000 }, async () => {
    const caller = new AbortController();
    const reason = new DOMException('Abort while observing a diagnostic', 'AbortError');
    const eventType = 'session.review.future';
    const reported = Promise.withResolvers<void>();
    const message = { sessionID: OPENCODE_TEST_SESSION, assistantMessageID: 'msg_review_buffered0001', ordinal: 0 };
    const events = [
      ...recorded.slice(1, delivered + 1),
      { event: { type: eventType, data: { sessionID: OPENCODE_TEST_SESSION } } },
      { event: { type: 'session.text.started', data: message } },
      { event: { type: 'session.text.delta', data: { ...message, delta: 'Native buffered output' } } },
      { ...interrupt, gate: 'interrupt' },
    ];
    const options = { onDiagnostic(diagnostic: OpenCodeDiagnostic) {
      if (diagnostic.eventType !== eventType) return;
      caller.abort(reason);
      reported.resolve();
    } };
    const scenario = { ...RECORDED, events: [events] };
    const harness = raw ? await direct('attached', scenario, options) : await createOpenCodeAttachHarness(scenario, { options });
    try {
      const session = await harness.resumeSession();
      const reader = session.startTurn({ ...openCodeTurn('Observe the workspace'), signal: caller.signal }).outputs[Symbol.asyncIterator]();
      const first = result(Promise.resolve(reader.next()));
      await reported.promise;
      await first;
      const after = await soon(result(Promise.resolve(reader.next())));
      if (after instanceof Error) assert.equal(after, reason);
      else assert.deepEqual(after, noOutput);
      await session.close({ reason: 'shutdown' });
    } finally {
      await harness.dispose();
    }
  });

  test(`${route} returning an idle turn reader does not wait for a settings restore`, { timeout: 12_000 }, async () => {
    const gate = fetchGate((path, method) => method === 'POST' && path === `/api/session/${OPENCODE_TEST_SESSION}/agent`);
    const harness = raw ? await direct('attached', RECORDED, { fetch: gate.fetch })
      : await createOpenCodeAttachHarness(RECORDED, { options: { fetch: gate.fetch } });
    try {
      const session = await harness.resumeSession();
      assert.equal((await selection(session, 'agent', 'triage')).status, 'completed');
      const reader = session.startTurn(openCodeTurn('Do not enter the turn')).outputs[Symbol.asyncIterator]();
      gate.arm();
      const closing = result(Promise.resolve(session.close({ reason: 'shutdown' })));
      assert.equal(await soon(gate.entered), undefined);
      assert.deepEqual(await soon(Promise.resolve(reader.return!())), noOutput);
      assert.equal(await soon(closing), waiting);
      gate.release();
      assert.ok(!(await closing instanceof Error));
      assert.equal(writes(harness, /\/agent$/u).at(-1)?.body.agent, 'build');
    } finally {
      gate.release();
      await harness.dispose();
    }
  });

  test(`${route} idle quota subscription returns normally with a live caller signal`, { timeout: 12_000 }, async () => {
    const harness = await createOpenCodeHarness({ events: [], usageLimits: {
      workspace: { id: 'wrk_1', name: 'Example', usageURL: 'https://example.invalid/usage' }, budgets: [],
    } }, { native: raw, driverConfiguration: { credentials: 'harness-login' } });
    const caller = new AbortController();
    try {
      const port = harness.instance.accountQuota;
      assert.equal(port.kind, 'query_and_observe');
      const reader = port.observe({ signal: caller.signal })[Symbol.asyncIterator]();
      let pending = result(Promise.resolve(reader.next()));
      const first = await soon(pending);
      if (first !== waiting) {
        assert.ok(!(first instanceof Error) && first && typeof first === 'object' && 'done' in first && !first.done);
        pending = result(Promise.resolve(reader.next()));
      }
      assert.deepEqual(await soon(result(Promise.resolve(reader.return!()))), noOutput);
      const pull = await soon(pending);
      if (raw) assert.deepEqual(pull, noOutput);
      else assert.ok(pull instanceof Error && pull.name === 'AbortError');
      assert.equal(caller.signal.aborted, false);
      assert.deepEqual(await reader.next(), noOutput);
    } finally {
      caller.abort();
      await harness.dispose();
    }
  });

  for (const action of ['throw', 'abort', 'return'] as const) {
    test(`${route} sign-in reader ${action} withdraws a pending OAuth poll`, { timeout: 12_000 }, async () => {
      const integrations: Record<string, unknown> = JSON.parse(readFileSync(openCodeRecordingPath('catalogs'), 'utf8')).integrations;
      const oauthPath = /\/connect\/oauth\//u;
      const gate = fetchGate((path, method) => method === 'DELETE' && oauthPath.test(path));
      const harness = await createOpenCodeHarness({ events: [], integrations,
        oauth: { 'openai:chatgpt-token-sharing': { polls: 10_000, outcome: 'pending' } },
      }, { native: raw, driverConfiguration: { credentials: 'harness-login' }, options: { fetch: gate.fetch, limits: { loginPollIntervalMs: 50 } } });
      const caller = new AbortController();
      const failure = new DOMException('Application stopped reading sign-in', 'AbortError');
      try {
        const port = harness.instance.adapter.authentication;
        assert.ok(port.kind === 'supported');
        const reader = port.start({ attemptId: 'login:withdrawal', flow: 'browser', methodId: 'openai:chatgpt-token-sharing',
          signal: caller.signal })[Symbol.asyncIterator]();
        const first = await reader.next();
        assert.equal(first.value?.kind === 'authentication' && first.value.progress.status, 'awaiting_user');
        const pending = result(Promise.resolve(reader.next()));
        await until(() => harness.requests().some(({ method, path }) => method === 'GET' && oauthPath.test(String(path))), 'the OAuth status was read');
        gate.arm();
        if (action === 'throw') {
          const thrown = await soon(result(Promise.resolve(reader.throw!(failure))));
          assert.equal(thrown, failure);
        }
        if (action === 'return') assert.deepEqual(await soon(result(Promise.resolve(reader.return!()))), noOutput);
        if (action === 'abort') caller.abort(failure);
        const pull = await soon(pending);
        if (action === 'abort') assert.equal(pull, failure);
        else assert.deepEqual(pull, noOutput);
        assert.equal(await soon(gate.entered), undefined, 'native cancellation begins before disposal');
        const after = await soon(result(Promise.resolve(reader.next())));
        if (action === 'abort') assert.ok(after === failure || (typeof after === 'object' && after !== null && 'done' in after && after.done));
        else assert.deepEqual(after, noOutput);
        gate.release();
        await until(() => writes(harness, oauthPath).some(({ method }) => method === 'DELETE'), 'the peer received OAuth cancellation');
      } finally {
        gate.release();
        await harness.dispose();
      }
    });
  }
}
