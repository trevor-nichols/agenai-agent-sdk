import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { setImmediate as yieldToIO } from 'node:timers/promises';

import { parseAgentManagedContentId } from '@agen-ai/agent-protocol';

import { CodexGuestError, runCodexGuest } from '../src/node/index.js';
import { isCodexAppServerRequest } from '../src/node/protocol.js';

import { createVerifiedInstance } from './support/verifiedInstance.js';
import { createCloseCallGraph } from './support/closeCallGraph.js';
import { CODEX_NEWEST_RECORDED_RELEASE, CODEX_RECORDED_RELEASES } from './support/codexReleases.js';
import { controls } from './support/controlledPeer.js';
import { publicAbortCases, publicLifecycleExceptions, readAbortCalls } from './support/publicAbortCases.js';
import { ENTRY_POINTS, lifecyclePeer, PUBLIC_WAIT_MS, settle, threadId } from './support/publicLifecycleHarness.js';
import { discoverLifecycleSurface, lifecycleMethodKey } from './support/publicLifecycleSurface.js';
import { settleWithin, waitUntil } from './support/providerExecutionReader.js';

const keys = new Set(discoverLifecycleSurface(createCloseCallGraph()).map(({ path }) => lifecycleMethodKey(path)));
const discoveryMethod = './node:createVerifiedCodexProvider().discover';
const controlledDiscoveryMethod = './node:createCodexControlledProvider().discover';
const guestMethod = './node:runCodexGuest';

test('every discovered method has an abort case or a recorded reason it has no caller wait', () => {
  assert.deepEqual([...keys].sort(), [
    guestMethod, discoveryMethod, controlledDiscoveryMethod, ...Object.keys(publicAbortCases), ...Object.keys(publicLifecycleExceptions),
  ].sort());
});

test(`${discoveryMethod}: an already aborted caller cannot start a probe`, async (t) => {
  const { discover, peer } = await createVerifiedInstance(t);
  assert.deepEqual(await discover(AbortSignal.abort()), { kind: 'unavailable', reason: 'canceled' });
  assert.equal(peer.processes.length, 0);
});

test(`${controlledDiscoveryMethod}: an already aborted caller cannot start a probe`, async (t) => {
  const { discover, peer } = await controls(t);
  const result = await settleWithin(discover(AbortSignal.abort()), 'controlled discovery to stop', PUBLIC_WAIT_MS);
  assert.deepEqual(result, { kind: 'unavailable', reason: { code: 'canceled', phase: 'discover', action: 'stop' } });
  assert.equal(peer.processes.length, 0);
});

// This standalone entry owns a sandbox reservation even when its caller arrives cancelled.
test(`${guestMethod}: a pre-aborted guest joins stop after both EOFs and leader exit`, { timeout: 5_000 }, async () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const release = Promise.withResolvers<void>();
  let stops = 0;
  let settled = false;
  const result = runCodexGuest({
    purpose: 'verify', signal: AbortSignal.abort(),
    streams: { stdin, stdout, stderr, exit: Promise.resolve({ kind: 'exited', code: 0 }) },
    verifyIdentity: () => assert.fail('A cancelled guest cannot authorize work'),
    stop() {
      stops++;
      stdout.end();
      stderr.end();
      stdin.destroy();
      return release.promise;
    },
  }).finally(() => { settled = true; });
  const cancelled = assert.rejects(result, (error) => error instanceof CodexGuestError && error.code === 'cancelled');
  try {
    await yieldToIO();
    assert.equal(stops, 1);
    assert.equal(settled, false);
  } finally {
    release.resolve();
    await cancelled;
  }
  assert.equal(stops, 1);
});

for (const api of ENTRY_POINTS) {
  test(`${api} Codex advertises sign-in flows without a method catalog`, async (t) => {
    const { instance } = await lifecyclePeer(t, api, CODEX_NEWEST_RECORDED_RELEASE);
    const authentication = instance.adapter.authentication;
    assert.equal(authentication.kind, 'supported');
    assert.equal(authentication.listMethods, undefined);
  });
}

for (const release of CODEX_RECORDED_RELEASES) {
  test(`${release} registry sign-in throw() at awaiting_user releases the reader and cancels the native login once`, async (t) => {
    const peer = await lifecyclePeer(t, 'registry', release, { signedOut: true });
    const authentication = peer.instance.adapter.authentication;
    assert.equal(authentication.kind, 'supported');
    const reader = authentication.start({ attemptId: 'public-sign-in', flow: 'browser', signal: new AbortController().signal })[Symbol.asyncIterator]();
    for (;;) {
      const read = await settleWithin(reader.next(), 'sign-in progress');
      assert.equal(read.done, false);
      if (read.value.kind === 'authentication' && read.value.progress.status === 'awaiting_user') break;
    }
    const thrown = new Error('the caller left');
    await assert.rejects(() => reader.throw!(thrown), (error) => error === thrown);
    assert.deepEqual(await settleWithin(reader.next(), 'the released reader', PUBLIC_WAIT_MS), { done: true, value: undefined });
    await waitUntil(() => peer.writes('account/login/cancel').length > 0, 'the native login cancel');
    assert.equal(peer.writes('account/login/cancel').length, 1);
  });
}

for (const api of ENTRY_POINTS) {
  test(`${api} a blocked quota pull ends on its caller's abort`, async (t) => {
    const peer = await lifecyclePeer(t, api, CODEX_NEWEST_RECORDED_RELEASE);
    const quota = peer.instance.accountQuota;
    assert.equal(quota.kind, 'query_and_observe');
    const caller = new AbortController();
    const pending = settle(quota.observe({ signal: caller.signal })[Symbol.asyncIterator]().next());
    assert.equal(await Promise.race([pending, new Promise((resolve) => setTimeout(resolve, 100, 'blocked'))]), 'blocked');
    caller.abort();
    const ended = await settleWithin(pending, 'the quota pull to end on abort', PUBLIC_WAIT_MS);
    if (api === 'raw') assert.deepEqual(ended, { value: { done: true, value: undefined } });
    else assert.equal((ended.error as Error | undefined)?.name, 'AbortError');
  });
}

for (const key of keys) {
  const invoke = publicAbortCases[key];
  if (invoke === undefined) continue;
  for (const api of ENTRY_POINTS) {
    test(`${api} ${key}: abort before dispatch`, async (t) => {
      const peer = await lifecyclePeer(t, api, CODEX_NEWEST_RECORDED_RELEASE, {
        ...(key === 'session.managedContent.listManagedContent' ? { managedContent: { revision: 1, entries: [{
          contentId: parseAgentManagedContentId('example-recipe'), revision: 1, kind: 'prompt', source: 'team', status: 'available',
          name: 'Example recipe', byteSize: 8, digest: { algorithm: 'sha256', value: '0'.repeat(64) },
          invocation: { kind: 'prompt_recipe', prompt: 'Continue', confirmation: 'none' },
        }] } } : {}),
      });
      await settleWithin(invoke(peer, AbortSignal.abort()), 'the pre-aborted public call', PUBLIC_WAIT_MS);
      if (!key.startsWith('session.')) assert.deepEqual(peer.wire, [], key);
    });
  }
}

const wireWaits: Readonly<Record<string, Readonly<{ purpose: string; methods: readonly string[] }>>> = {
  checkReadiness: { purpose: 'probe', methods: ['initialize', 'account/read', 'model/list'] },
  'configuration.listConfiguration': { purpose: 'probe', methods: ['initialize', 'model/list'] },
  'authenticationState.read': { purpose: 'probe', methods: ['initialize', 'account/read'] },
  'environment.readEnvironment': { purpose: 'environment', methods: ['initialize', 'skills/list'] },
  'accountQuota.query': { purpose: 'account_quota', methods: ['initialize', 'account/rateLimits/read'] },
  'adapter.createSession': { purpose: 'session', methods: ['initialize', 'thread/start'] },
  'adapter.resumption.resumeSession': { purpose: 'session', methods: ['initialize', 'thread/resume'] },
  'adapter.branching.branchSession': { purpose: 'session', methods: ['thread/read', 'thread/fork'] },
  'adapter.authentication.signOut': { purpose: 'login', methods: ['initialize', 'account/logout'] },
};
const lateWrites = new Set(['thread/start', 'thread/resume', 'thread/fork', 'account/logout']);

for (const key of keys) {
  const plan = wireWaits[key];
  if (!plan) continue;
  for (const method of plan.methods) for (const api of ENTRY_POINTS) {
    test(`${api} ${key}: abort while Codex owes ${method}`, async (t) => {
      const peer = await lifecyclePeer(t, api, CODEX_NEWEST_RECORDED_RELEASE);
      const held = Promise.withResolvers<() => void>();
      peer.state.hook = (message, native, purpose, answer) => {
        if (purpose !== plan.purpose || !isCodexAppServerRequest(message)) return false;
        const branch = key === 'adapter.branching.branchSession';
        const reply = !branch ? answer : () => native.push({
          id: message.id,
          result: { thread: {
            id: message.method === 'thread/fork' ? 'test-child-thread' : threadId,
            sessionId: 'test-source-session',
            forkedFromId: message.method === 'thread/fork' ? threadId : null,
            turns: [{ id: 'test-anchor', status: 'completed' }],
          } },
        });
        if (message.method !== method) {
          if (!branch || message.method !== 'thread/read') return false;
          reply();
          return true;
        }
        const allowShutdown = native.ignoreShutdown();
        let released = false;
        const release = () => {
          if (released) return;
          released = true;
          reply();
          allowShutdown();
        };
        held.resolve(release);
        t.after(release);
        return true;
      };
      const caller = new AbortController();
      const result = settle(Promise.resolve().then(() => readAbortCalls[key]!(peer, caller.signal)));
      const release = await settleWithin(held.promise, `native dispatch of ${method}`);
      caller.abort();
      try {
        const outcome = await settleWithin(result, 'the caller to leave before the native receipt', PUBLIC_WAIT_MS);
        if (key === 'adapter.authentication.signOut') assert.deepEqual(outcome, { value: { status: 'accepted' } });
        else assert.equal((outcome.error as Error | undefined)?.name, 'AbortError');
        assert.deepEqual(peer.reports(method), []);
      } finally {
        release();
      }
      if (lateWrites.has(method)) {
        await waitUntil(() => peer.reports(method).length > 0, `an owned late receipt for ${method}`);
        assert.deepEqual(peer.reports(method), ['codex_call_answered_after_wait']);
        assert.equal(peer.writes(method).length, 1);
      }
    });
  }
}
