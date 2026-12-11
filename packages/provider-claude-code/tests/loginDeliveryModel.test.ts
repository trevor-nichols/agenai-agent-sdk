import assert from 'node:assert/strict';
import { setImmediate as flush } from 'node:timers/promises';
import test from 'node:test';

import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

import { createClaudeCodeLoginDelivery } from '../src/node/authentication/loginDelivery.js';
import type { ClaudeCodeLoginResult } from '../src/node/authentication/loginFlow.js';

const events = ['pull', 'native-completes', 'cancel', 'abort-cancel', 'return', 'abort-reader', 'dispose'] as const;
type Step = typeof events[number];
type Terminal = 'completed' | 'canceled';
type Channel = 'reader' | 'diagnostic' | 'cancel';

function* paths(prefix: readonly Step[], remaining: readonly Step[]): Generator<readonly Step[]> {
  if (remaining.length === 0) yield prefix;
  for (const step of remaining) yield* paths([...prefix, step], remaining.filter((candidate) => step !== candidate));
}

/**
 * Item 7: state observed before a stop survives it. A reader still holding the iterable receives the outcome, or one report covers
 * it once the reader is gone; a cancel caller still waiting receives it as the cancel's own result, which is never the reader's.
 */
function reference(path: readonly Step[]): readonly (readonly [Channel, Terminal])[] {
  const leftBy = Math.min(path.indexOf('return'), path.indexOf('abort-reader'));
  const nativeAt = path.indexOf('native-completes');
  const pulledAt = path.indexOf('pull');
  const cancelAt = path.indexOf('cancel');
  // A cancel whose caller had not aborted stops the attempt, so it settles within the cancel's own step and the caller receives it.
  const waited = cancelAt < path.indexOf('abort-cancel');
  const firstStop = Math.min(waited ? cancelAt : Infinity, leftBy, path.indexOf('dispose'));
  const status = nativeAt < firstStop ? 'completed' : 'canceled';
  const settledAt = Math.min(nativeAt, firstStop);
  const toReader = pulledAt < leftBy && settledAt < leftBy;
  const deliveries: [Channel, Terminal][] = [];
  if (toReader) deliveries.push(['reader', status]);
  if (waited) deliveries.push(['cancel', status]);
  if (!toReader) deliveries.push(['diagnostic', status]);
  return deliveries.sort();
}

test('every order of reader departure, native settlement, cancellation and disposal delivers the login outcome once per recipient', async () => {
  let checked = 0;
  for (const path of paths([], events)) {
    // Model an entered login. The public tests exercise registration and cancel before first pull.
    const native = Promise.withResolvers<ClaudeCodeLoginResult>();
    const lifetime = new AbortController();
    const readerCaller = new AbortController();
    const cancelCaller = new AbortController();
    const delivered: [Channel, ClaudeCodeLoginResult['status']][] = [];
    const prompt = { kind: 'authentication' } as AgentProviderOutput;
    const attempt = createClaudeCodeLoginDelivery({
      instance: lifetime.signal, signal: readerCaller.signal,
      run: async (signal, publish) => {
        signal.addEventListener('abort', () => native.resolve({ status: 'canceled' }), { once: true });
        publish(prompt);
        return native.promise;
      },
      publish: (terminal) => { delivered.push(['reader', terminal.status]); return prompt; },
      report: (terminal) => delivered.push(['diagnostic', terminal.status]),
      failed: () => assert.fail('the deterministic command cannot fail'),
    });
    const reader = attempt.outputs[Symbol.asyncIterator]();
    await reader.next();
    for (const step of path) {
      if (step === 'pull') void reader.next();
      if (step === 'native-completes') native.resolve({ status: 'completed' });
      if (step === 'cancel') void attempt.cancel(cancelCaller.signal).then(({ status }) => {
        if (status === 'completed' || status === 'canceled') delivered.push(['cancel', status]);
      }, () => undefined);
      if (step === 'abort-cancel') cancelCaller.abort();
      if (step === 'return') void reader.return!();
      if (step === 'abort-reader') readerCaller.abort();
      if (step === 'dispose') lifetime.abort();
      await flush();
    }
    assert.deepEqual([...delivered].sort(), reference(path), path.join(', '));
    checked += 1;
  }
  assert.equal(checked, 5_040);
});

for (const order of ['cancel-before-return', 'return-before-cancel'] as const) {
  for (const abort of [false, true]) test(`held login settlement with ${order}, cancel abort=${abort}`, async () => {
    const native = Promise.withResolvers<ClaudeCodeLoginResult>();
    const caller = new AbortController();
    const prompt = { kind: 'authentication' } as AgentProviderOutput;
    const reports: string[] = [];
    const attempt = createClaudeCodeLoginDelivery({
      instance: new AbortController().signal,
      run: (_signal, publish) => { publish(prompt); return native.promise; },
      publish: () => assert.fail('the reader has left'),
      report: ({ status }) => reports.push(status),
      failed: () => assert.fail('the command did not reject'),
    });
    const reader = attempt.outputs[Symbol.asyncIterator]();
    await reader.next();
    if (order === 'return-before-cancel') await reader.return!();
    const cancel = attempt.cancel(caller.signal);
    if (order === 'cancel-before-return') await reader.return!();
    if (abort) caller.abort();
    native.resolve({ status: 'canceled' });
    assert.equal((await cancel).status, abort ? 'accepted' : 'canceled');
    assert.deepEqual(reports, ['canceled']);
    assert.equal((await reader.next()).done, true);
  });
}

for (const held of ['held', 'pulling'] as const) {
  for (const abort of [false, true]) test(`login settlement with the reader ${held}, cancel abort=${abort}`, async () => {
    const native = Promise.withResolvers<ClaudeCodeLoginResult>();
    const caller = new AbortController();
    const prompt = { kind: 'authentication' } as AgentProviderOutput;
    const published: string[] = [];
    const reports: string[] = [];
    const attempt = createClaudeCodeLoginDelivery({
      instance: new AbortController().signal,
      run: (_signal, publish) => { publish(prompt); return native.promise; },
      publish: ({ status }) => { published.push(status); return prompt; },
      report: ({ status }) => reports.push(status),
      failed: () => assert.fail('the command did not reject'),
    });
    const reader = attempt.outputs[Symbol.asyncIterator]();
    await reader.next();
    const pending = held === 'pulling' ? reader.next() : undefined;
    const cancel = attempt.cancel(caller.signal);
    if (abort) caller.abort();
    native.resolve({ status: 'canceled' });
    assert.equal((await cancel).status, abort ? 'accepted' : 'canceled');
    assert.equal((await (pending ?? reader.next())).done, false);
    assert.equal((await reader.next()).done, true);
    assert.deepEqual([published, reports], [['canceled'], []]);
  });
}
