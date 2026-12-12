import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentEnvironmentId, parseAgentOperationId, parseAgentOperationInvocationId, parseAgentTurnId } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

import { CODEX_COMPACT_CONTEXT_OPERATION_ID } from '../src/node/interactionCatalog.js';
import { isCodexAppServerRequest } from '../src/node/protocol.js';
import { codexSessionInput } from './support/codexHarness.js';
import { CODEX_NEWEST_RECORDED_RELEASE } from './support/codexReleases.js';
import { providerOutputIterator, settleWithin, waitUntil } from './support/providerExecutionReader.js';
import { acknowledgeTurn, completeTurn, ENTRY_POINTS, lifecyclePeer, methodOf, PUBLIC_WAIT_MS, settle, startTurn, threadId } from './support/publicLifecycleHarness.js';

const CLOSE = { reason: 'other' } as const;
const turn = () => new Promise<void>(setImmediate);
const DONE = { done: true, value: undefined };

for (const api of ENTRY_POINTS) {
  for (const operation of ['readiness', 'configuration', 'authentication state'] as const) {
    test(`${api} ${operation} honors caller abort before entry and during probe shutdown`, async (t) => {
      const peer = await lifecyclePeer(t, api, CODEX_NEWEST_RECORDED_RELEASE);
      const check = (signal: AbortSignal) => {
        if (operation === 'configuration') return peer.instance.configuration!.listConfiguration({ signal });
        if (operation === 'authentication state') return peer.instance.authenticationState!.read({ signal });
        return peer.instance.checkReadiness({ signal });
      };
      const alreadyStopped = AbortSignal.abort();
      await assert.rejects(Promise.resolve().then(() => check(alreadyStopped)), { name: 'AbortError' });
      assert.deepEqual(peer.launches, []);

      const release = Promise.withResolvers<() => void>();
      peer.state.hook = (message, native, purpose) => {
        if (purpose === 'probe' && isCodexAppServerRequest(message) && message.method === 'account/read') {
          const allowShutdown = native.ignoreShutdown();
          const finish = () => { allowShutdown(); native.exit(0); };
          t.after(finish);
          native.process.stdin.once('finish', () => release.resolve(finish));
        }
        if (purpose === 'probe' && isCodexAppServerRequest(message) && message.method === 'model/list' && operation === 'configuration') {
          const allowShutdown = native.ignoreShutdown();
          const finish = () => { allowShutdown(); native.exit(0); };
          t.after(finish);
          native.process.stdin.once('finish', () => release.resolve(finish));
        }
        return false;
      };
      const caller = new AbortController();
      const outcome = settle(Promise.resolve().then(() => check(caller.signal)));
      const finish = await settleWithin(release.promise, 'the probe to begin closing');
      caller.abort();
      try {
        assert.equal(((await settleWithin(outcome, 'probe caller to leave', PUBLIC_WAIT_MS)).error as Error)?.name, 'AbortError');
      } finally {
        finish();
      }
    });
  }

  test(`${api} opening abort leaves a held session-home acquisition owned`, async (t) => {
    const entered = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    const home = Promise.withResolvers<string>();
    const peer = await lifecyclePeer(t, api, CODEX_NEWEST_RECORDED_RELEASE, {
      async sessionHome() {
        entered.resolve();
        return { path: await home.promise, release: async () => released.resolve() };
      },
    });
    const caller = new AbortController();
    const opening = settle(peer.open({ signal: caller.signal }));
    await settleWithin(entered.promise, 'session-home acquisition');
    caller.abort();
    try {
      assert.equal(((await settleWithin(opening, 'opening caller to leave', PUBLIC_WAIT_MS)).error as Error)?.name, 'AbortError');
      assert.deepEqual(peer.writes('thread/start'), []);
    } finally {
      home.resolve(peer.workingDirectory);
    }
    await settleWithin(released.promise, 'release of the late session home');
    assert.deepEqual(peer.writes('thread/start'), []);
  });

  test(`${api} instance environment read abort leaves a held shutdown owned`, async (t) => {
    const peer = await lifecyclePeer(t, api, CODEX_NEWEST_RECORDED_RELEASE);
    const entered = Promise.withResolvers<() => void>();
    const environment = peer.instance.environment;
    assert.notEqual(environment.kind, 'unsupported');
    peer.state.hook = (message, native, purpose) => {
      if (purpose !== 'environment' || methodOf(message) !== 'initialize') return false;
      const allowShutdown = native.ignoreShutdown();
      const finish = () => { allowShutdown(); native.exit(0); };
      t.after(finish);
      native.process.stdin.once('finish', () => entered.resolve(finish));
      return false;
    };
    assert.ok(environment.kind === 'read' || environment.kind === 'read_and_watch');
    const caller = new AbortController();
    const read = settle(environment.readEnvironment({
      configuration: codexSessionInput({ workingDirectory: peer.workingDirectory }).configuration,
      workingDirectory: peer.workingDirectory,
      environmentId: parseAgentEnvironmentId('public-environment'),
      signal: caller.signal,
    }));
    const finish = await settleWithin(entered.promise, 'environment client shutdown');
    caller.abort();
    try {
      assert.equal(((await settleWithin(read, 'environment caller to leave before shutdown', PUBLIC_WAIT_MS)).error as Error)?.name, 'AbortError');
    } finally {
      finish();
    }
  });

  for (const exit of ['abort', 'return'] as const) {
    test(`${api} a session environment watch's pending pull ends on ${exit}`, async (t) => {
      const peer = await lifecyclePeer(t, api, CODEX_NEWEST_RECORDED_RELEASE);
      const session = await peer.open();
      assert.equal(session.environment.kind, 'read_and_watch');
      const caller = new AbortController();
      try {
        const watch = session.environment.watchEnvironment({ environmentId: parseAgentEnvironmentId('public-watch'), signal: caller.signal });
        const reader = watch[Symbol.asyncIterator]();
        const pending = settle(reader.next());
        await turn();
        if (exit === 'return') {
          assert.deepEqual(await settleWithin(reader.return!(), 'watch return with a blocked pull', PUBLIC_WAIT_MS), DONE);
          const result = await settleWithin(pending, 'watch pull after returning', PUBLIC_WAIT_MS);
          if (api === 'raw') assert.deepEqual(result, { value: DONE });
          else assert.equal((result.error as Error | undefined)?.name, 'AbortError');
        } else {
          caller.abort();
          const result = await settleWithin(pending, 'watch pull after caller abort', PUBLIC_WAIT_MS);
          if (api === 'raw') assert.deepEqual(result, { value: DONE });
          else assert.equal((result.error as Error | undefined)?.name, 'AbortError');
        }
      } finally {
        caller.abort();
        await session.close(CLOSE);
      }
    });
  }

  test(`${api} compaction abort leaves a blocked application output callback`, async (t) => {
    const peer = await lifecyclePeer(t, api, CODEX_NEWEST_RECORDED_RELEASE);
    const session = await peer.open();
    assert.equal(session.operations.kind, 'supported');
    const entered = Promise.withResolvers<void>();
    const callback = Promise.withResolvers<void>();
    peer.state.hook = (message, native) => {
      if (!isCodexAppServerRequest(message) || message.method !== 'thread/compact/start') return false;
      acknowledgeTurn(message, native);
      for (const phase of ['started', 'completed']) {
        native.push({ method: `item/${phase}`, params: { threadId, turnId: 'turn-file-change', item: { type: 'contextCompaction', id: 'test-compaction' } } });
      }
      completeTurn(native);
      return true;
    };
    const caller = new AbortController();
    const outputs: AgentProviderOutput[] = [];
    const invocationId = parseAgentOperationInvocationId('public-compaction');
    const received = settle(session.operations.invokeOperation({
      invocation: { invocationId, operationId: parseAgentOperationId(CODEX_COMPACT_CONTEXT_OPERATION_ID), expectedRevision: 1, values: [] },
      observationTurnId: parseAgentTurnId('public-compaction-observation'), signal: caller.signal,
      onOutput(output) { outputs.push(output); entered.resolve(); return callback.promise; },
    }));
    await settleWithin(entered.promise, 'the application compaction callback');
    caller.abort();
    try {
      assert.deepEqual(await settleWithin(received, 'compaction caller to leave before its callback', PUBLIC_WAIT_MS),
        { value: { invocationId, status: 'accepted' } });
    } finally {
      callback.resolve();
    }
    // The caller left, and the compaction's own output still reaches the application, in Codex's order.
    const items = () => outputs.flatMap((output) => output.kind === 'event'
      && (output.event.type === 'item.started' || output.event.type === 'item.completed') ? [`${output.event.type} ${output.event.payload.status}`] : []);
    await waitUntil(() => items().length >= 2, () => `the compaction item to close; received ${JSON.stringify(items())}`);
    assert.deepEqual(items(), ['item.started in_progress', 'item.completed completed']);
    await session.close(CLOSE);
  });

  for (const reader of ['turn', 'login'] as const) {
    test(`${api} returning a blocked ${reader} iterator releases the consumer`, async (t) => {
      const peer = await lifecyclePeer(t, api, CODEX_NEWEST_RECORDED_RELEASE, { signedOut: reader === 'login' });
      const session = reader === 'turn' ? await peer.open() : undefined;
      const sent = Promise.withResolvers<() => void>();
      peer.state.hook = (message, native) => {
        if (!isCodexAppServerRequest(message)) return false;
        if (reader === 'turn' && message.method === 'turn/start') {
          sent.resolve(() => { acknowledgeTurn(message, native); completeTurn(native); });
          return true;
        }
        if (reader === 'login' && message.method === 'account/login/start') {
          sent.resolve(() => {
            native.push({ id: message.id, result: { type: 'chatgpt', authUrl: 'https://example.invalid', loginId: 'test-login' } });
          });
          return true;
        }
        return false;
      };
      const auth = peer.instance.adapter.authentication;
      assert.equal(auth.kind, 'supported');
      const outputs = session ? startTurn(session).outputs : auth.start({ attemptId: 'returned-login', flow: 'browser' });
      const iterator = providerOutputIterator(outputs);
      const pulling = settle(Array.fromAsync({ [Symbol.asyncIterator]: () => ({ next: () => iterator.next() }) }));
      const answer = await settleWithin(sent.promise, 'native write awaiting a reply');
      try {
        assert.deepEqual(await settleWithin(iterator.return!(), 'iterator return before native answer', PUBLIC_WAIT_MS), DONE);
      } finally {
        answer();
      }
      await pulling;
      await session?.close(CLOSE);
    });
  }

  test(`${api} login pull abort leaves its native start owned`, async (t) => {
    const peer = await lifecyclePeer(t, api, CODEX_NEWEST_RECORDED_RELEASE, { signedOut: true });
    const sent = Promise.withResolvers<() => void>();
    peer.state.hook = (message, native) => {
      if (!isCodexAppServerRequest(message) || message.method !== 'account/login/start') return false;
      sent.resolve(() => native.push({ id: message.id, result: { type: 'chatgpt', authUrl: 'https://example.invalid', loginId: 'test-login' } }));
      return true;
    };
    const auth = peer.instance.adapter.authentication;
    assert.equal(auth.kind, 'supported');
    const caller = new AbortController();
    const reading = settle(Array.fromAsync(auth.start({ attemptId: 'aborted-login', flow: 'browser', signal: caller.signal })));
    const answer = await settleWithin(sent.promise, 'the sign-in start to reach Codex');
    caller.abort();
    try {
      const result = await settleWithin(reading, 'the login reader to leave before the answer', PUBLIC_WAIT_MS);
      assert.equal((result.error as Error | undefined)?.name, 'AbortError');
      assert.deepEqual(peer.reports('account/login/start'), []);
    } finally {
      answer();
    }
    await waitUntil(() => peer.reports('account/login/start').length > 0, 'one late native start receipt');
    assert.deepEqual(peer.reports('account/login/start'), ['codex_call_answered_after_wait']);
    assert.equal(peer.writes('account/login/start').length, 1);
  });

  test(`${api} stderr reports callback failures while the turn completes`, async (t) => {
    let calls = 0;
    const peer = await lifecyclePeer(t, api, CODEX_NEWEST_RECORDED_RELEASE, { stderr() {
      calls++;
      if (calls === 1) throw new Error('stderr observer threw');
      return Promise.reject(new Error('stderr observer rejected'));
    } });
    const session = await peer.open();
    peer.state.hook = (message, native) => {
      if (!isCodexAppServerRequest(message) || message.method !== 'turn/start') return false;
      native.writeStderr('first test line\n');
      native.writeStderr('second test line\n');
      acknowledgeTurn(message, native);
      completeTurn(native);
      return true;
    };
    const outputs = await Array.fromAsync(startTurn(session).outputs);
    await session.close(CLOSE);
    assert.ok(outputs.some((output) => output.kind === 'event' && output.event.type === 'turn.completed'));
    assert.equal(calls, 2);
    assert.deepEqual(peer.diagnostics.filter(({ operation }) => operation === 'stderr').map(({ reasonCode }) => reasonCode),
      ['codex_application_callback_failed', 'codex_application_callback_failed']);
  });

  for (const mode of ['throw', 'reject'] as const) {
    test(`${api} a session home admission that fails by ${mode} refuses opening before its native write`, async (t) => {
      let called = 0;
      const error = new Error('application session admission refused');
      const peer = await lifecyclePeer(t, api, CODEX_NEWEST_RECORDED_RELEASE, { sessionHome: () => {
        called++;
        if (mode === 'throw') throw error;
        return Promise.reject(error);
      } });
      await assert.rejects(Promise.resolve().then(() => peer.open()), /session admission refused/u);
      assert.equal(called, 1);
      assert.deepEqual(peer.writes('thread/start'), []);
    });
  }

  test(`${api} disposal joins and reports a pending login until exit is observed`, async (t) => {
    const peer = await lifecyclePeer(t, api, CODEX_NEWEST_RECORDED_RELEASE, { signedOut: true, requestTimeoutMs: 200 });
    const auth = peer.instance.adapter.authentication;
    assert.equal(auth.kind, 'supported');
    const live = Promise.withResolvers<() => void>();
    peer.state.hook = (message, native) => {
      if (!isCodexAppServerRequest(message) || message.method !== 'account/login/start') return false;
      const allowShutdown = native.ignoreShutdown();
      const exit = () => { allowShutdown(); native.exit(0); };
      t.after(exit);
      live.resolve(exit);
      return true;
    };
    const reading = settle(Array.fromAsync(auth.start({ attemptId: 'pending-login', flow: 'browser' })));
    const exit = await settleWithin(live.promise, 'the login start');
    try {
      const disposal = await settleWithin(peer.dispose(), 'bounded disposal with an owned native start', 1800);
      assert.equal(disposal?.kind, 'cleanup_owed');
      assert.deepEqual(peer.reports('account/login/start'), []);
    } finally {
      exit();
    }
    await reading;
    await turn();
    assert.equal(await settleWithin(peer.dispose(), 'retry after exit'), undefined);
  });

  for (const method of ['thread/start', 'account/logout'] as const) {
    test(`${api} disposal never takes the one report of a joined ${method} whose application caller departed on its own`, async (t) => {
      const peer = await lifecyclePeer(t, api, CODEX_NEWEST_RECORDED_RELEASE);
      const written = Promise.withResolvers<() => void>();
      const stopping = Promise.withResolvers<void>();
      peer.state.hook = (message, native) => {
        if (!isCodexAppServerRequest(message) || message.method !== method) return false;
        const allowShutdown = native.ignoreShutdown();
        native.process.stdin.once('finish', () => stopping.resolve());
        t.after(() => native.exit(0));
        written.resolve(() => {
          native.push({ id: message.id, result: method === 'thread/start'
            ? { thread: { id: threadId }, approvalPolicy: 'on-request', sandbox: { type: 'readOnly' } }
            : {} });
          allowShutdown();
        });
        return true;
      };
      const controller = new AbortController();
      const auth = peer.instance.adapter.authentication;
      assert.equal(auth.kind, 'supported');
      const opening = method === 'thread/start'
        ? settle(peer.open({ signal: controller.signal }))
        : settle(auth.signOut!({ signal: controller.signal }));
      const answer = await settleWithin(written.promise, `the native ${method}`);
      controller.abort();
      const cleanup = settle(peer.dispose());
      try {
        await settleWithin(stopping.promise, 'cleanup to join the native process');
      } finally {
        answer();
      }
      await opening;
      await cleanup;
      assert.deepEqual(peer.reports(method), ['codex_call_answered_after_wait']);
    });
  }

  test(`${api} each joined close has a distinct caller signal`, async (t) => {
    let home = '';
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const peer = await lifecyclePeer(t, api, CODEX_NEWEST_RECORDED_RELEASE, {
      async sessionHome() {
        return { path: home, release() { entered.resolve(); return release.promise; } };
      },
    });
    home = peer.workingDirectory;
    const session = await peer.open();
    const one = new AbortController();
    const two = new AbortController();
    const first = settle(session.close({ ...CLOSE, signal: one.signal }));
    const second = settle(session.close({ ...CLOSE, signal: two.signal }));
    await settleWithin(entered.promise, 'close to enter the held home release');
    one.abort();
    try {
      const early = await settleWithin(first, 'only the first close caller to depart', PUBLIC_WAIT_MS);
      // MS009 c47 makes a canceled registry wait reject independently of the provider cleanup.
      if (api === 'registry') assert.equal(early.error, one.signal.reason);
      else assert.equal(early.value?.kind, 'cleanup_owed');
      const shared = await Promise.race([second.then(() => 'resolved'), new Promise((resolve) => setTimeout(resolve, 30, 'waiting'))]);
      assert.equal(shared, 'waiting');
    } finally {
      release.resolve();
    }
    assert.equal((await second).value, undefined);
  });
}
