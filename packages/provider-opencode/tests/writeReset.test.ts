// ------------------------------------------------------------------------------------------------
//                writeReset.test.ts - Review 33 A P1-2: a reset is no answer while OpenCode lives; the write stays owed until it settles
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { invoke } from './support/lifecycleScene.js';
import { attachedScene, nativeFetch, outcomeOf, routeOf, selectTriage, triageWrite } from './support/writeScene.js';

type Native = Readonly<{ data?: Readonly<{ id?: string }>; id?: string }>;

for (const mode of ['select', 'create'] as const) {
  test(`a ${mode} write reset before OpenCode applies it leaves close and disposal owing it`, { timeout: 10_000 }, async () => {
    const [sent, apply, applied] = [Promise.withResolvers<void>(), Promise.withResolvers<void>(), Promise.withResolvers<Native>()];
    const { peer, instance, resume, create } = await attachedScene({
      async fetch(url, init) {
        if (!(mode === 'select' ? triageWrite(url, init) : routeOf(url, init) === 'POST /api/session')) return nativeFetch(url, init);
        sent.resolve();
        void apply.promise.then(() => nativeFetch(url, init)).then(async (reply) => {
          const text = await reply.text();
          applied.resolve((text ? JSON.parse(text) : {}) as Native);
        }).catch(applied.reject);
        throw new TypeError('socket reset after dispatch, before the HTTP response');
      },
    });
    let operation: Promise<string> | undefined;
    try {
      const session = mode === 'select' ? await resume() : undefined;
      operation = outcomeOf(session ? selectTriage(session) : create());
      await sent.promise;
      const returned = await operation;
      const close = session ? await outcomeOf(session.close({ reason: 'idle' })) : undefined;
      const disposals = [await outcomeOf(instance.dispose()), await outcomeOf(instance.dispose())];
      apply.resolve();
      await applied.promise;
      assert.ok(disposals.every((result) => result !== 'resolved'), JSON.stringify({ returned, close, disposals }));
    } finally {
      apply.resolve();
      await operation;
      await peer.dispose();
      await Promise.resolve(instance.dispose()).catch(() => undefined);
    }
  });
}

test('an abandoned creation reset while OpenCode lives reports nothing before OpenCode settles it', { timeout: 10_000 }, async () => {
  const [sent, reset, apply, created] = [Promise.withResolvers<void>(), Promise.withResolvers<void>(), Promise.withResolvers<void>(), Promise.withResolvers<Native>()];
  const controller = new AbortController();
  const reports: unknown[] = [];
  const { peer, instance, create } = await attachedScene({
    onDiagnostic(row) { if (row.reasonCode === 'opencode_write_settled_unawaited') reports.push([row.operation, row.outcome]); },
    async fetch(url, init) {
      if (routeOf(url, init) !== 'POST /api/session') return nativeFetch(url, init);
      sent.resolve();
      void apply.promise.then(() => nativeFetch(url, init)).then(async (reply) => created.resolve((await reply.json()) as Native), created.reject);
      await reset.promise;
      throw new TypeError('connection reset after dispatch, before the response');
    },
  });
  let opening: Promise<string> | undefined;
  try {
    opening = outcomeOf(create({ signal: controller.signal }));
    await sent.promise;
    controller.abort();
    assert.notEqual(await Promise.race([opening, delay(200, 'pending')]), 'pending');
    reset.resolve();
    await delay(100);
    const beforeNative = reports.slice();
    apply.resolve();
    const applied = await created.promise;
    assert.ok((applied.data ?? applied).id);
    assert.deepEqual(beforeNative, []);
  } finally {
    reset.resolve();
    apply.resolve();
    await opening;
    await peer.dispose();
    await Promise.resolve(instance.dispose()).catch(() => undefined);
  }
});

// Review 43 A: a write no read-back decides (a compaction's) stays close's too: close owes it until OpenCode settles it.
test('a compaction write reset before OpenCode answers leaves close owing it, the attached server alive', { timeout: 10_000 }, async () => {
  const sent = Promise.withResolvers<void>();
  const { peer, instance, resume } = await attachedScene({
    async fetch(url, init) {
      if (!(init?.method === 'POST' && new URL(String(url)).pathname.endsWith('/compact'))) return nativeFetch(url, init);
      sent.resolve();
      throw new TypeError('socket reset after dispatch, before the HTTP response');
    },
  });
  try {
    const session = await resume();
    const compaction = outcomeOf(invoke(session, 'compact-session'));
    await sent.promise;
    await compaction;
    assert.equal(await outcomeOf(session.close({ reason: 'idle' })), 'opencode_close_deadline_exceeded');
  } finally {
    await peer.dispose();
    await Promise.resolve(instance.dispose()).catch(() => undefined);
  }
});
