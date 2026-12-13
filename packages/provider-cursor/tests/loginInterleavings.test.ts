import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';
import type { SdkLoginOptions } from '@cursor/sdk';
import { createCursorProviderDriver, type CursorSdkModule } from '../src/node/index.js';
import { createScriptedCursorSdk } from '../src/testing/index.js';
import { definition, fakeKey } from './support.js';
import { enumerateLoginOrders, loginEvents, loginReference,
  type LoginEvent, type LoginObservation } from './support/loginReference.js';
import { compatibility } from './support/recordings.js';

const idle = () => new Promise<void>(resolve => setImmediate(resolve));
const url = 'https://cursor.com/login?challenge=obviously-fake-login-order';
const attemptId = 'attempt:order';
const deadlineMs = 100;

interface Trial {
  readonly stream: AsyncIterable<AgentProviderOutput>;
  readonly sdk: SdkLoginOptions;
  readonly startSignal: AbortController;
  readonly cancelSignal: AbortController;
  readonly view: LoginObservation;
  id?: string;
  reader?: AsyncIterator<AgentProviderOutput>;
}

async function loginPort(t: TestContext) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const diagnostics: { attempt: number; code: string }[] = [];
  let attemptIndex = 0;
  let entered = Promise.withResolvers<SdkLoginOptions>();
  let answer = Promise.withResolvers<boolean>();
  let minted = false;
  const sdk = createScriptedCursorSdk(compatibility);
  const port: CursorSdkModule = { ...sdk, Cursor: { ...sdk.Cursor, auth: {
    async status() { return { status: 'logged-out' }; },
    async login(options = {}) {
      entered.resolve(options);
      const success = await answer.promise;
      if (!minted) options.signal?.throwIfAborted();
      if (!success) throw new Error('fixture login refusal');
      return { apiKey: fakeKey, apiKeyExpiresAtMs: Date.now() + 1_000 };
    },
    async logout() {},
  } } };
  const instance = await createCursorProviderDriver({ credentials: 'harness-login', settingSources: [], sdk: async () => port,
    onDiagnostic({ fieldPath, reasonCode }) { if (fieldPath === 'auth.login') diagnostics.push({ attempt: attemptIndex, code: reasonCode }); },
  }).materialize(definition);
  t.after(() => instance.dispose());
  const auth = instance.adapter.authentication;
  if (auth.kind !== 'supported') throw new Error('Expected stored login support');
  const startLogin = auth.start;

  return async function run(trace: readonly LoginEvent[]) {
    const reference = loginReference();
    diagnostics.length = 0;
    const attempts: Trial[] = [];

    async function start(): Promise<Trial> {
      attemptIndex = attempts.length;
      entered = Promise.withResolvers<SdkLoginOptions>();
      answer = Promise.withResolvers<boolean>();
      minted = false;
      const startSignal = new AbortController();
      const cancelSignal = new AbortController();
      const stream = startLogin({ attemptId, flow: 'browser', signal: startSignal.signal,
        deadlineAt: new Date(Date.now() + deadlineMs).toISOString() });
      const sdk = await entered.promise;
      const view: LoginObservation = { stopped: false, reads: [], receipts: [] };
      const attempt = { stream, sdk, startSignal, cancelSignal, view };
      attempts.push(attempt);
      return attempt;
    }

    let current = await start();
    try {
      for (const [index, event] of trace.entries()) {
        const { sdk, view } = current;
        switch (event) {
          case 'acquire': current.reader = current.stream[Symbol.asyncIterator](); break;
          case 'next': {
            const reader = current.reader;
            if (!reader) throw new Error('A next event requires an acquired reader');
            const attempt = current;
            const index = view.reads.push('waiting') - 1;
            void reader.next().then(result => {
              if (result.done) { view.reads[index] = 'done'; return; }
              const output: AgentProviderOutput = result.value;
              if (output.kind !== 'authentication') { view.reads[index] = 'rejected'; return; }
              if (output.progress.providerLoginId !== undefined) attempt.id = output.progress.providerLoginId;
              view.reads[index] = output.progress.status;
            }, () => { view.reads[index] = 'rejected'; });
            break;
          }
          case 'return': await current.reader?.return?.(); break;
          case 'progress': sdk.onLoginUrl?.(url); break;
          case 'mint': minted = true; break;
          case 'success': answer.resolve(true); break;
          case 'refusal': answer.resolve(false); break;
          case 'startAbort': current.startSignal.abort(); break;
          case 'cancelAbort': current.cancelSignal.abort(); break;
          case 'cancel':
          case 'join':
          case 'staleCancel': {
            const id = event === 'staleCancel' ? attempts[0]?.id : current.id;
            if (event === 'staleCancel') assert.ok(id);
            const index = view.receipts.push('waiting') - 1;
            void Promise.resolve(auth.cancel({ attemptId,
              ...(id === undefined ? {} : { providerLoginId: id }),
              ...(event === 'cancel' ? { signal: current.cancelSignal.signal } : {}),
            })).then(receipt => {
              view.receipts[index] = receipt.error?.code === 'cursor_login_unknown' ? 'cursor_login_unknown'
                : receipt.error || receipt.outputs || (receipt.status !== 'completed' && receipt.status !== 'accepted'
                  && receipt.status !== 'canceled') ? 'rejected' : receipt.status;
            }, () => { view.receipts[index] = 'rejected'; });
            break;
          }
          case 'deadline': t.mock.timers.tick(deadlineMs); break;
          case 'retry': current = await start(); break;
        }
        await idle();
        for (const attempt of attempts) attempt.view.stopped = attempt.sdk.signal?.aborted ?? false;
        reference.step(event);
        const observed = { attempts: attempts.map(({ view }) => view), diagnostics: [...diagnostics] };
        const context = trace.slice(0, index + 1).join(' → ');
        const deliveries = reference.requiredDeliveries();
        assert.deepEqual(reference.deliveryCounts(reference.observe()), deliveries, `reference delivery: ${context}`);
        assert.deepEqual(reference.deliveryCounts(observed), deliveries, `provider delivery: ${context}`);
        assert.deepEqual(observed, reference.observe(), context);
      }
    } finally {
      answer.resolve(false);
      for (const attempt of attempts) await attempt.reader?.return?.();
      await idle();
    }
  };
}

const cases = [
  { name: 'late first read after a cancel caller leaves', trace: ['mint', 'cancel', 'cancelAbort', 'success', 'acquire', 'next'] },
  { name: 'stale cancel after retry', trace: ['acquire', 'progress', 'next', 'success', 'retry', 'staleCancel'] },
  { name: 'start abort while the key is being minted', trace: ['acquire', 'progress', 'next', 'next', 'mint', 'startAbort', 'success'] },
  { name: 'return after settlement before the first read', trace: ['success', 'acquire', 'return'] },
] as const satisfies readonly { name: string; trace: readonly LoginEvent[] }[];

for (const { name, trace } of cases) test(`login event model covers ${name}`, { timeout: 10_000 }, async t => {
  const run = await loginPort(t);
  await run(trace);
});

const ranges = [
  { name: 'all events', events: loginEvents, depth: 4, expected: 2_347 },
  { name: 'retry and stale cancel', events: ['acquire', 'next', 'progress', 'success', 'retry', 'staleCancel'], depth: 6, expected: 86 },
  { name: 'reader departure and key minting', events: ['acquire', 'next', 'progress', 'mint', 'startAbort', 'success', 'return'],
    depth: 7, expected: 1_458 },
  { name: 'joined cancellation and deadline', events: ['acquire', 'next', 'cancel', 'join', 'cancelAbort', 'success', 'refusal', 'deadline'],
    depth: 6, expected: 3_420 },
] as const satisfies readonly { name: string; events: readonly LoginEvent[]; depth: number; expected: number }[];

for (const { name, events, depth, expected } of ranges) {
  test(`bounded login event orders match the receipt model for ${name}`, { timeout: 50_000 }, async t => {
    const run = await loginPort(t);
    let count = 0;
    for (const trace of enumerateLoginOrders(events, depth)) {
      await run(trace);
      count++;
    }
    assert.equal(count, expected);
    t.diagnostic(`${count} orders at depth ${depth}`);
  });
}
