// ------------------------------------------------------------------------------------------------
//                guestHost.test.ts - Isolated Codex guest protocol and callback lifetime - Node streams
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import { PassThrough, Writable } from 'node:stream';
import test from 'node:test';
import { setImmediate as yieldToIO } from 'node:timers/promises';

import { CodexGuestError, runCodexGuest, type CodexGuestOptions } from '../src/node/guestHost/index.js';

const bounds = { timeout: 5_000 };
const challenge = { verificationUrl: 'https://auth.openai.com/codex/device', userCode: 'ABCD-1234' };
const binding = 'sha256:' + 'a'.repeat(64);
const frame = (value: unknown) => JSON.stringify(value) + '\n';
const prompt = frame({ kind: 'challenge', ...challenge });
const identity = frame({ kind: 'identity', binding });
const completed = frame({ kind: 'completed' });

function peer() {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const delivered = Promise.withResolvers<void>();
  const received: string[] = [];
  const stdin = new Writable({
    write(bytes, _, done) { received.push(bytes.toString()); done(); },
  });
  stdin.once('finish', delivered.resolve);
  const exit = Promise.withResolvers<Awaited<CodexGuestOptions['streams']['exit']>>();
  const stopped = Promise.withResolvers<void>();
  let stops = 0;
  const options: CodexGuestOptions = {
    purpose: 'verify', timeoutMs: 2_000, streams: { stdin, stdout, stderr, exit: exit.promise },
    verifyIdentity(value) { assert.equal(value, binding); },
    async stop() {
      stops++;
      stopped.resolve();
      stdout.destroy();
      stderr.destroy();
      stdin.destroy();
      exit.resolve({ kind: 'unavailable', reason: 'sandbox_stopped' });
    },
  };
  return {
    options, received, stdout, stderr, delivered: delivered.promise, stopped: stopped.promise, stops: () => stops,
    finish(last: string, code = 0) {
      stdout.end(last);
      stderr.end();
      exit.resolve({ kind: 'exited', code });
    },
  };
}

function expectFailure(result: Promise<void>, code: CodexGuestError['code']) {
  return assert.rejects(result, (error: unknown) => {
    assert.ok(error instanceof CodexGuestError);
    assert.equal(error.code, code);
    assert.equal(error.cause, undefined);
    assert.doesNotMatch(String(error.stack) + JSON.stringify(error), /sensitive|ABCD|auth\.openai|sha256/u);
    return true;
  });
}

test('one private login display, one verified binding and one binary acceptance followed by EOF', bounds, async () => {
  const p = peer();
  const displayed: unknown[] = [];
  const verified: string[] = [];
  let invalidated = false;
  const result = runCodexGuest({
    ...p.options, purpose: 'login',
    async onChallenge(value, signal) {
      displayed.push(value);
      signal.addEventListener('abort', () => { invalidated = true; });
    },
    verifyIdentity(value) { verified.push(value); },
  });
  p.stderr.write('sensitive');
  for (const byte of Buffer.from(prompt + identity)) {
    p.stdout.write(Buffer.from([byte]));
    await yieldToIO();
  }
  await p.delivered;
  assert.deepEqual(displayed, [challenge]);
  assert.deepEqual(verified, [binding]);
  assert.deepEqual(p.received, ['{"kind":"accept"}\n']);
  p.finish(completed);
  assert.equal(await result, undefined);
  assert.equal(invalidated, true);
  assert.equal(p.stops(), 0);
});

test('a completed smoke turn yields no agent text and requires EOF and a clean exit', bounds, async () => {
  for (const [last, code] of [[completed, 0], [completed, 1], ['', 0], [completed + completed, 0],
    [frame({ kind: 'completed', output: 'sensitive' }), 0], [completed + 'x', 0]] as const) {
    const p = peer();
    const result = runCodexGuest({ ...p.options, purpose: 'work' });
    p.stdout.write(identity);
    await p.delivered;
    p.finish(last, code);
    if (last === completed && !code) assert.equal(await result, undefined);
    else await expectFailure(result, 'unavailable');
  }
});

test('foreign, malformed, duplicate and unexpected frames cannot authorize a login', bounds, async () => {
  const invalid = [
    frame({ kind: 'challenge', ...challenge, verificationUrl: challenge.verificationUrl + '?sensitive' }),
    frame({ kind: 'challenge', ...challenge, verificationUrl: 'https://auth.openai.com@other.test/codex/device' }),
    frame({ kind: 'challenge', ...challenge, userCode: 'ABCD-1234\n' }),
    frame({ kind: 'challenge', ...challenge, token: 'sensitive' }),
    prompt.replace('"kind":', '"kind":"ignored","kind":'),
    identity, completed, '\n', 'x'.repeat(4096), prompt + prompt,
    prompt + frame({ kind: 'identity', binding, key: 'sensitive' }),
    prompt + frame({ kind: 'identity', binding: 'sha256:abc' }),
  ];
  for (const output of invalid) {
    const p = peer();
    let calls = 0;
    const result = runCodexGuest({ ...p.options, purpose: 'login', async onChallenge() { calls++; } });
    p.stdout.write(output);
    await expectFailure(result, 'unavailable');
    assert.equal(calls, output.startsWith(prompt) ? 1 : 0);
    assert.deepEqual(p.received, []);
    assert.equal(p.stops(), 1);
  }
});

test('a non-login challenge never reaches a display callback, and a stale binding cannot start work', bounds, async () => {
  for (const purpose of ['verify', 'work', 'logout'] as const) {
    for (const output of [prompt, identity]) {
      const p = peer();
      let calls = 0;
      const result = runCodexGuest({ ...p.options, purpose, async onChallenge() { calls++; },
        verifyIdentity() { throw new Error('sensitive'); } });
      p.stdout.write(output);
      await expectFailure(result, output === prompt ? 'unavailable' : 'identity_mismatch');
      assert.equal(calls, 0);
      assert.deepEqual(p.received, []);
      assert.equal(p.stops(), 1);
    }
  }
});

test('expiry and cancellation stop the guest, invalidate display and join late callbacks before returning', bounds, async () => {
  for (const code of ['expired', 'cancelled'] as const) {
    const p = peer();
    const controller = new AbortController();
    const entered = Promise.withResolvers<AbortSignal>();
    const release = Promise.withResolvers<void>();
    let settled = false;
    let calls = 0;
    const result = runCodexGuest({
      ...p.options, purpose: 'login', signal: controller.signal, timeoutMs: code === 'expired' ? 100 : 1_000,
      async onChallenge(_, signal) { entered.resolve(signal); await release.promise; throw new Error('sensitive'); },
      verifyIdentity() { calls++; },
    }).finally(() => { settled = true; });
    const failure = expectFailure(result, code);
    p.stdout.write(prompt + identity);
    const display = await entered.promise;
    if (code === 'cancelled') controller.abort(new Error('sensitive'));
    await p.stopped;
    await yieldToIO();
    assert.ok(display.aborted);
    assert.equal(settled, false);
    release.resolve();
    await failure;
    assert.equal(calls, 0);
    assert.deepEqual(p.received, []);
    assert.equal(p.stops(), 1);
  }
});

test('an aborted owner cannot accept, even if cancellation occurs inside the identity callback', bounds, async () => {
  for (const before of [true, false]) {
    const p = peer();
    const controller = new AbortController();
    if (before) controller.abort();
    let calls = 0;
    const result = runCodexGuest({ ...p.options, signal: controller.signal,
      verifyIdentity() { calls++; controller.abort(); } });
    if (!before) p.stdout.write(identity);
    await expectFailure(result, 'cancelled');
    assert.equal(calls, before ? 0 : 1);
    assert.deepEqual(p.received, []);
    assert.equal(p.stops(), 1);
  }
});

test('duplicate identity and concurrent reuse of the same stream cannot enter a second verifier', bounds, async () => {
  const p = peer();
  const result = runCodexGuest(p.options);
  await expectFailure(runCodexGuest(p.options), 'unavailable');
  p.stdout.write(identity);
  await p.delivered;
  p.stdout.write(identity);
  await expectFailure(result, 'unavailable');
  assert.equal(p.received.length, 1);
  assert.equal(p.stops(), 1);
});

test('oversized stderr, broken streams and failed cleanup are reported without diagnostics', bounds, async () => {
  for (const failure of ['oversized', 'broken', 'stop']) {
    const p = peer();
    const result = runCodexGuest({ ...p.options, async stop() {
      if (failure === 'stop') throw new Error('sensitive');
      await p.options.stop();
    } });
    if (failure === 'oversized') p.stderr.write(Buffer.alloc(128 * 1024));
    else p.stderr.destroy(new Error('sensitive'));
    await expectFailure(result, failure === 'stop' ? 'cleanup_pending' : 'unavailable');
  }
});

test('native failure reasons survive only an exact failure receipt and exit 1', bounds, async () => {
  for (const reason of ['device_disabled', 'native_failure', 'sign_in_required', 'invalid_layout'] as const) {
    const p = peer();
    const result = runCodexGuest({ ...p.options, purpose: 'login', async onChallenge() {} });
    p.finish(frame({ kind: 'failed', reason }), 1);
    await expectFailure(result, reason);
    assert.deepEqual(p.received, []);
  }
});

test('an unexpected async verifier is joined and never authorizes work', bounds, async () => {
  const p = peer();
  const release = Promise.withResolvers<void>();
  let settled = false;
  const result = runCodexGuest({ ...p.options, async verifyIdentity() {
    await release.promise;
    throw new Error('sensitive');
  } }).finally(() => { settled = true; });
  const failure = expectFailure(result, 'identity_mismatch');
  p.stdout.write(identity);
  await p.stopped;
  await yieldToIO();
  assert.equal(settled, false);
  release.resolve();
  await failure;
  assert.deepEqual(p.received, []);
});

test('a completion cannot arrive before the private acceptance is delivered', bounds, async () => {
  const p = peer();
  const pending = new Writable({ write() {} });
  const result = runCodexGuest({
    ...p.options, streams: { ...p.options.streams, stdin: pending },
    async stop() { pending.destroy(); await p.options.stop(); },
  });
  p.finish(identity + completed);
  await expectFailure(result, 'unavailable');
  assert.equal(p.stops(), 1);
});

test('a display exception never exposes the challenge or reaches identity verification', bounds, async () => {
  const p = peer();
  let calls = 0;
  const result = runCodexGuest({
    ...p.options, purpose: 'login', async onChallenge(value) { throw new Error(value.userCode); },
    verifyIdentity() { calls++; },
  });
  p.stdout.write(prompt + identity);
  await expectFailure(result, 'unavailable');
  assert.equal(calls, 0);
  assert.deepEqual(p.received, []);
});
