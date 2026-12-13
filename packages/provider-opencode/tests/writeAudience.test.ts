import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import type { OpenCodeDiagnostic } from '../src/node/index.js';
import { openCodeRecordingPath, readOpenCodeRecording } from '../src/testing/index.js';
import { createOpenCodeAttachHarness } from './support/attachHarness.js';
import { createOpenCodeHarness, openCodeTurn, until } from './support/harness.js';
import { direct, fetchGate, RECORDED, writes } from './support/lifecycleScene.js';

const settledWrites = (diagnostics: readonly OpenCodeDiagnostic[], operation: string) =>
  diagnostics.filter((entry) => entry.reasonCode === 'opencode_write_settled_unawaited' && entry.operation === operation);
const nativeFetch = globalThis.fetch;
const interruptPath = /\/interrupt$/u;

for (const raw of [true, false]) {
  for (const cleanup of ['close', 'dispose'] as const) {
    test(`${raw ? 'raw' : 'registry'} ${cleanup}'s teardown joins an interrupt only once its active-session read returns: a caller leaving before keeps its report`, { timeout: 12_000 }, async () => {
      const diagnostics: OpenCodeDiagnostic[] = [];
      const post = fetchGate((path, method) => method === 'POST' && interruptPath.test(path), { answerFirst: true });
      const active = fetchGate((path) => path === '/api/session/active');
      const options = { onDiagnostic: (diagnostic: OpenCodeDiagnostic) => diagnostics.push(diagnostic),
        fetch: ((url, init) => interruptPath.test(new URL(String(url)).pathname) ? post.fetch(url, init) : active.fetch(url, init)) satisfies typeof fetch };
      const events = readOpenCodeRecording('native-turn').slice(1, 6);
      const scene = { ...RECORDED, events: [events], interruptSettleMs: 100 };
      const registry = raw ? undefined : await createOpenCodeAttachHarness(scene, { options });
      const native = raw ? await direct('attached', scene, options) : undefined;
      const harness = registry ?? native!;
      try {
        const session = await harness.resumeSession();
        const command = openCodeTurn('Observe the workspace');
        const reader = session.startTurn(command).outputs[Symbol.asyncIterator]();
        assert.equal((await reader.next()).done, false);
        await until(() => harness.requests().some(({ kind }) => kind === 'delivered'), 'the peer delivered the prompt');
        assert.equal(session.interruption.kind, 'supported');
        const caller = new AbortController();
        post.arm();
        const interrupt = session.interruption.interruptTurn({ turnId: command.turnId, reason: 'user_requested', signal: caller.signal });
        await post.entered;
        active.arm();
        const closing = Promise.resolve().then(async () => {
          if (cleanup === 'close') await session.close({ reason: 'shutdown' });
          else if (registry) await registry.instance.dispose();
          else await native!.disposeInstance!();
        });
        void closing.catch(() => undefined);
        // The application interrupt's response is held, so an active read here belongs to cleanup.
        if (cleanup === 'dispose') await active.entered;
        else await Promise.resolve().then(() => undefined);
        caller.abort();
        assert.equal((await interrupt).status, 'accepted');
        post.release();
        await delay(50);
        active.release();
        await closing;
        await reader.return?.();
        assert.equal(writes(harness, interruptPath).length, 1);
        // Close's or disposal's teardown had not joined the interrupt as its caller left, so the caller keeps its one
        // report (the 10:55 departure moment, review 48 A's P1).
        assert.deepEqual(settledWrites(diagnostics, 'session.interrupt').map(({ outcome }) => outcome), ['answered']);
      } finally {
        post.release();
        active.release();
        await harness.dispose();
      }
    });
  }

  for (const depart of [false, true]) {
    test(`${raw ? 'raw' : 'registry'} sign-out response reset with both callers ${depart ? 'departing' : 'receiving completion'}`, { timeout: 20_000 }, async () => {
      const catalogs = JSON.parse(readFileSync(openCodeRecordingPath('catalogs'), 'utf8'));
      const integrations = { ...catalogs.integrations, data: catalogs.integrations.data.map((entry: { id: string }) => ({
        ...entry, connections: entry.id === 'openai' ? [{ type: 'credential', id: 'cred_openai_key', label: 'OpenAI', method: 'key' }] : [],
      })) };
      const reset = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const draining = Promise.withResolvers<void>();
      const releaseDrain = Promise.withResolvers<void>();
      const diagnostics: OpenCodeDiagnostic[] = [];
      const harness = await createOpenCodeHarness({ events: [], integrations, resetCredentialRemovalResponse: true },
        { native: raw, driverConfiguration: { credentials: 'harness-login' }, options: {
          onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
          async fetch(url, init) {
            const response = nativeFetch(url, init);
            if (new URL(String(url)).pathname === '/api/event') {
              const events = await response;
              if (!events.body) return events;
              const reader = events.body.getReader();
              const body = new ReadableStream<Uint8Array>({
                async pull(controller) {
                  const chunk = await reader.read().catch(() => ({ done: true as const, value: undefined }));
                  if (!chunk.done) return controller.enqueue(chunk.value);
                  draining.resolve();
                  await releaseDrain.promise;
                  controller.close();
                },
                cancel: () => reader.cancel(),
              });
              return new Response(body, { status: events.status, headers: events.headers });
            }
            if (init?.method !== 'DELETE') return response;
            return response.catch(async (error: unknown) => {
              reset.resolve();
              await release.promise;
              throw error;
            });
          },
        } });
      try {
        const port = harness.instance.adapter.authentication;
        assert.ok(port.kind === 'supported' && port.signOut);
        const firstCaller = new AbortController();
        const secondCaller = new AbortController();
        const first = port.signOut({ signal: firstCaller.signal });
        await reset.promise;
        const second = port.signOut({ signal: secondCaller.signal });
        if (depart) {
          firstCaller.abort();
          secondCaller.abort();
        }
        release.resolve();
        assert.deepEqual((await Promise.all([first, second])).map(({ status }) => status),
          depart ? ['accepted', 'accepted'] : ['completed', 'completed']);
        await draining.promise;
        releaseDrain.resolve();
        if (depart) await until(() => settledWrites(diagnostics, 'credential.remove').length > 0, 'the unanswered removal was reported');
        else await delay(50);
        const removed = harness.requests().filter(({ method, path }) => method === 'DELETE' && path === '/api/credential/cred_openai_key');
        assert.equal(removed.length, 1);
        assert.deepEqual(settledWrites(diagnostics, 'credential.remove').map(({ outcome }) => outcome), depart ? ['unanswered'] : []);
      } finally {
        release.resolve();
        releaseDrain.resolve();
        await harness.dispose();
      }
    });
  }
}
