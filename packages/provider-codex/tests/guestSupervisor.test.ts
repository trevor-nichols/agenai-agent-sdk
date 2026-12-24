// ------------------------------------------------------------------------------------------------
//                guestSupervisor.test.ts - Guarded native transcript tests for one Codex guest
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { setImmediate as nextTick } from 'node:timers/promises';

import { codexHome, GuestFailure, workspace, type Fields, type GuestMessage, type Purpose } from '../src/node/guest/contract.js';
import { runOperation } from '../src/node/guest/session.js';
import { nativeEnvironment } from '../src/node/guest/store.js';
import { hostDecision, nativeChannel } from '../src/node/guest/transport.js';

const bounds = { timeout: 3000 };
const signedOut = { account: null, userId: null, workspaceRouting: null, requiresOpenaiAuth: true };
const signedIn = {
  account: { type: 'chatgpt', email: 'sensitive@example.invalid' },
  userId: 'sensitive-user', workspaceRouting: { chatgptAccountId: 'sensitive-account' }, requiresOpenaiAuth: true,
};
const challenge = {
  type: 'chatgptDeviceCode', verificationUrl: 'https://auth.openai.com/codex/device', userCode: 'ABCD-1234', loginId: 'sensitive-id',
};
const turn = { id: 'sensitive-turn', status: 'inProgress', error: null, items: [] };
const threadId = 'sensitive-thread';
const approval = '{"kind":"accept"}\n';

function peer() {
  const lifetime = new AbortController();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const host = new PassThrough();
  const server = nativeChannel({ stdin, stdout, stderr }, lifetime);
  const decision = hostDecision(host, lifetime);
  const messages: GuestMessage[] = [];
  const calls: string[] = [];
  const reads: boolean[] = [];
  const account: Fields[] = [];
  const offered = Promise.withResolvers<void>();
  let current: Fields = signedIn;
  let start: Fields = challenge;
  let end: Fields = { success: true, error: null, loginId: challenge.loginId };
  let item: Fields = { type: 'agentMessage', id: 'item', text: 'OK', phase: 'final_answer' };
  let terminal: Fields = { ...turn, status: 'completed' };
  const send = (...frames: Fields[]) => {
    const bytes = Buffer.from(frames.map((frame) => JSON.stringify(frame) + '\n').join(''));
    stdout.write(bytes.subarray(0, 3));
    stdout.write(bytes.subarray(3));
  };
  stdin.on('data', (chunk: Buffer) => {
    const { id, method, params } = JSON.parse(chunk.toString());
    calls.push(method);
    switch (method) {
      case 'initialize':
        send({ id, result: { userAgent: 'fixture/0.1', codexHome, platformOs: 'linux' } });
        return;
      case 'initialized': return;
      case 'account/read':
        reads.push(params.refreshToken);
        send({ id, result: account.shift() ?? current });
        return;
      case 'account/login/start':
        assert.deepEqual(params, { type: 'chatgptDeviceCode' });
        send({ id, result: start }, { method: 'account/login/completed', params: end });
        return;
      case 'account/logout':
        current = signedOut;
        send({ id, result: {} });
        return;
      case 'thread/start':
        assert.deepEqual(params, { cwd: workspace, ephemeral: true });
        send({ id, result: { thread: { id: threadId }, cwd: workspace, modelProvider: 'openai' } });
        return;
      case 'turn/start':
        assert.deepEqual(params, { threadId, input: [{
          type: 'text', text: 'Reply with exactly OK. Do not use tools or modify any files.', text_elements: [],
        }] });
        send({ id, result: { turn } }, { method: 'item/completed', params: { threadId, turnId: turn.id, item } },
          { method: 'turn/completed', params: { threadId, turn: terminal } });
        return;
      default: assert.fail('Unexpected native operation.');
    }
  });
  return {
    account, calls, host, messages, reads, stdout, stderr, lifetime, offered: offered.promise,
    challenge(value: Fields) { start = value; },
    loginResult(value: Fields) { end = value; },
    item(value: Fields) { item = value; },
    terminal(value: Fields) { terminal = value; },
    run(purpose: Purpose, auto = true) {
      if (purpose === 'login') account.unshift(signedOut);
      return runOperation({
        purpose, server, decision, verifyStore: async () => {},
        emit(message) {
          messages.push(message);
          if (message.kind === 'identity') {
            offered.resolve();
            if (auto) host.end(approval);
          }
        },
      });
    },
  };
}

async function failure(operation: Promise<void>, reason: GuestFailure['reason']) {
  await assert.rejects(operation, (error: unknown) => {
    assert.ok(error instanceof GuestFailure);
    assert.equal(error.reason, reason);
    assert.doesNotMatch(String(error.stack) + JSON.stringify(error), /sensitive|ABCD-1234/u);
    return true;
  });
}

test('one private challenge followed by one opaque binding, stable across fresh workloads', bounds, async () => {
  const login = peer();
  await login.run('login');
  assert.deepEqual(login.messages[0], { kind: 'challenge', verificationUrl: challenge.verificationUrl, userCode: challenge.userCode });
  assert.match(JSON.stringify(login.messages[1]), /^\{"kind":"identity","binding":"sha256:[a-f0-9]{64}"\}$/u);
  assert.equal(login.messages.length, 2);
  const work = peer();
  work.stderr.write('sensitive');
  const operation = work.run('work', false);
  await work.offered;
  assert.deepEqual(work.messages, login.messages.slice(1));
  work.host.write(approval);
  await nextTick();
  assert.ok(!work.calls.includes('thread/start'));
  work.host.end();
  await operation;
  assert.deepEqual(work.calls.slice(3), ['account/read', 'thread/start', 'account/read', 'turn/start', 'account/read']);
  assert.doesNotMatch(JSON.stringify(work.messages), /sensitive|ABCD-1234|OK/u);
});

test('anonymous, alternate or incomplete account evidence cannot reach a thread', bounds, async () => {
  for (const [value, reason] of [
    [signedOut, 'sign_in_required'], [{ ...signedIn, requiresOpenaiAuth: false }, 'unavailable'],
    [{ ...signedIn, userId: null }, 'unavailable'], [{ ...signedIn, workspaceRouting: null }, 'unavailable'],
    [{ ...signedIn, account: { type: 'apiKey' } }, 'identity_mismatch'],
  ] as const) {
    const p = peer();
    p.account.push(value);
    await failure(p.run('work'), reason);
    assert.deepEqual(p.messages, []);
    assert.ok(!p.calls.includes('thread/start'));
  }
});

test('identity drift stops work before inference, including between thread and turn', bounds, async () => {
  const p = peer();
  p.account.push(signedIn, signedIn, { ...signedIn, workspaceRouting: { chatgptAccountId: 'other' } });
  await failure(p.run('work'), 'identity_mismatch');
  assert.ok(!p.calls.includes('turn/start'));
  for (const purpose of ['work', 'verify', 'logout'] as const) {
    const lost = peer();
    lost.account.push(signedIn, { ...signedIn, userId: 'other' });
    await failure(lost.run(purpose), 'identity_mismatch');
    assert.deepEqual(lost.calls, ['initialize', 'initialized', 'account/read', 'account/read']);
    assert.ok(!lost.reads.includes(true));
  }
});

test('only verify requests refresh once and reconfirms, logout checks signed-out state', bounds, async () => {
  const verification = peer();
  await verification.run('verify');
  assert.deepEqual(verification.reads, [false, false, true, false]);
  const changed = peer();
  changed.account.push(signedIn, signedIn, { ...signedIn, userId: 'other' });
  await failure(changed.run('verify'), 'identity_mismatch');
  assert.deepEqual(changed.reads, [false, false, true]);
  const logout = peer();
  await logout.run('logout');
  assert.deepEqual(logout.calls.slice(3), ['account/read', 'account/logout', 'account/read']);
  const retained = peer();
  retained.account.push(signedIn, signedIn, signedIn);
  await failure(retained.run('logout'), 'native_failure');
  assert.equal(retained.calls.filter((method) => method === 'account/logout').length, 1);
});

test('malformed challenges and mismatched, disabled or expired completions fail privately', bounds, async () => {
  for (const value of [
    { ...challenge, verificationUrl: challenge.verificationUrl + '?sensitive' },
    { ...challenge, userCode: 'ABCD-1234\n' }, { ...challenge, type: 'chatgpt' },
  ]) {
    const p = peer();
    p.challenge(value);
    await failure(p.run('login'), 'unavailable');
    assert.deepEqual(p.messages, []);
  }
  for (const [loginId, error, reason] of [
    ['other', null, 'native_failure'],
    [challenge.loginId, 'Device code login is disabled sensitive', 'device_disabled'],
    [challenge.loginId, 'device login expired sensitive', 'expired'],
  ] as const) {
    const p = peer();
    p.loginResult({ success: error === null, error, loginId });
    await failure(p.run('login'), reason);
    assert.equal(p.messages.length, 1);
  }
});

test('require clean completion for the same turn, the expected final reply and no tool items', bounds, async () => {
  for (const data of [{ ...turn, status: 'failed' }, { ...turn, id: 'other', status: 'completed' }]) {
    const p = peer();
    p.terminal(data);
    await failure(p.run('work'), 'native_failure');
  }
  for (const item of [{ type: 'commandExecution' }, { type: 'agentMessage', text: 'sensitive', phase: 'final_answer' }]) {
    const p = peer();
    p.item(item);
    await failure(p.run('work'), 'native_failure');
    assert.doesNotMatch(JSON.stringify(p.messages), /sensitive/u);
  }
});

test('reject unsolicited acceptance, malformed or replayed input, and cancellation', bounds, async () => {
  const early = peer();
  early.host.write(approval);
  await failure(early.run('work'), 'cancelled');
  for (const response of ['', approval + approval, approval.trim(), 'other\n']) {
    const p = peer();
    const running = p.run('work', false);
    await p.offered;
    p.host.end(response);
    await failure(running, 'cancelled');
    assert.ok(!p.calls.includes('thread/start'));
  }
  const abandoned = peer();
  const running = abandoned.run('work', false);
  await abandoned.offered;
  abandoned.lifetime.abort(new GuestFailure('expired'));
  await failure(running, 'expired');
});

test('drain diagnostics and reject approval requests, malformed frames and excessive native output', bounds, async () => {
  for (const bytes of [
    '{"id":12,"method":"item/commandExecution/requestApproval","params":{}}\n',
    '{"id":1,"result":{"token":"sensitive"}}\n', 'sensitive\n', Buffer.from([0xff, 10]), Buffer.alloc(1024 * 1024 + 1),
  ]) {
    const p = peer();
    const running = p.run('work', false);
    await p.offered;
    p.stdout.write(bytes);
    await failure(running, 'native_failure');
  }
  const noisy = peer();
  const pending = noisy.run('work', false);
  await noisy.offered;
  noisy.stderr.write(Buffer.alloc(8 * 1024 * 1024));
  await failure(pending, 'native_failure');
});

test('native startup rejects ambient keys, redirected homes and untrusted proxies', () => {
  const env = {
    HOME: '/home/sandbox', TMPDIR: '/tmp', PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
  };
  assert.deepEqual(nativeEnvironment(env), { ...env, CODEX_HOME: codexHome });
  for (const key of ['OPENAI_API_KEY', 'CODEX_API_KEY', 'CODEX_HOME', 'HOME', 'HTTPS_PROXY']) {
    assert.throws(() => nativeEnvironment({ ...env, [key]: 'sensitive' }), GuestFailure);
  }
});
