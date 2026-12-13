// ------------------------------------------------------------------------------------------------
//                receiptsLive.test.ts - An open restore settles only by OpenCode's answer or its exit, and close reports what OpenCode holds (item 7, review 31 A)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { createOpenCodeAttachHarness } from './support/attachHarness.js';
import { until } from './support/harness.js';
import { settle } from './support/interruptibleTurn.js';
import { RECORDED, SESSION_PATH, selection, writes } from './support/lifecycleScene.js';

const nativeFetch = globalThis.fetch;
const RESTORE = /^opencode_setting(?:_unconfirmed|s_(?:not_restored|restored_late)|_unreadable)$|^opencode_default_not_restored$/u;
const agents = (harness: Parameters<typeof writes>[0]) => writes(harness, /\/agent$/u).map(({ body }) => (body as { agent?: string }).agent);
const agentPost = (url: unknown, init: RequestInit | undefined, agent: string) => new URL(String(url)).pathname === `${SESSION_PATH}/agent`
  && init?.method === 'POST' && (JSON.parse(String(init.body)) as { agent?: string }).agent === agent;
const stored = async (url: string) => ((await (await nativeFetch(new URL(SESSION_PATH, url))).json()) as { data: { agent?: string } }).data.agent;

test('review 31 A P1-2: an attached server that drops only its event stream still owns its first unanswered restore', { timeout: 12_000 }, async () => {
  const [drop, open, answer] = [Promise.withResolvers<void>(), Promise.withResolvers<number>(), Promise.withResolvers<void>()];
  const codes: string[] = [];
  let [receipts, subscribed] = [0, 0];
  const harness = await createOpenCodeAttachHarness({ ...RECORDED, rejectedAgents: ['build'], refusal: 400 } as never, { options: {
    limits: { serverStartTimeoutMs: 700, requestTimeoutMs: 7_000 },
    onDiagnostic: ({ reasonCode }) => { codes.push(reasonCode); },
    async fetch(url, init) {
      const pathname = new URL(String(url)).pathname;
      const native = await nativeFetch(url, init);
      if (pathname.endsWith('/event') && ++subscribed === 1) {
        const source = native.body!.getReader();
        let dropped = false;
        const body = new ReadableStream({
          start(controller) {
            void drop.promise.then(() => {
              dropped = true;
              controller.error(new Error('the native event socket disconnected'));
              return source.cancel();
            }).catch(() => undefined);
          },
          async pull(controller) {
            const next = await source.read();
            if (!dropped) {
              if (next.done) controller.close();
              else controller.enqueue(next.value);
            }
          },
          cancel() { return source.cancel(); },
        });
        return new Response(body, { status: native.status, headers: native.headers });
      }
      if (agentPost(url, init, 'build') && ++receipts === 1) {
        open.resolve(native.status);
        await answer.promise;
      }
      return native;
    },
  } });
  try {
    const session = await harness.resumeSession();
    assert.equal((await selection(session, 'agent', 'triage')).status, 'completed');
    const closing = settle(session.close({ reason: 'idle' }));
    assert.equal(await open.promise, 400);
    drop.resolve();
    await delay(500);
    assert.equal(await stored(harness.server().url), 'triage');
    const before = { sent: agents(harness), reported: codes.filter((code) => code === 'opencode_settings_not_restored') };
    answer.resolve();
    await closing;
    await until(() => codes.includes('opencode_settings_not_restored'), 'the refusal to be reported');
    assert.deepEqual(before, { sent: ['triage', 'build'], reported: [] });
  } finally {
    answer.resolve();
    drop.resolve();
    await harness.dispose().catch(() => undefined);
  }
});

test('review 31 A P1-2: a restore receipt stays live past the request timeout while OpenCode stays up', { timeout: 7_000 }, async () => {
  const [entered, answer, detached] = [Promise.withResolvers<number>(), Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const codes: string[] = [];
  let signal: AbortSignal | undefined;
  const harness = await createOpenCodeAttachHarness({ ...RECORDED, rejectedAgents: ['build'], refusal: 400 } as never, { options: {
    limits: { serverStartTimeoutMs: 400, requestTimeoutMs: 1_300 },
    onDiagnostic: ({ reasonCode }) => { codes.push(reasonCode); },
    async fetch(url, init) {
      if (new URL(String(url)).pathname.endsWith('/event')) init?.signal?.addEventListener('abort', () => detached.resolve(), { once: true });
      const result = await nativeFetch(url, init);
      if (agentPost(url, init, 'build')) {
        signal = init?.signal ?? undefined;
        entered.resolve(result.status);
        await answer.promise;
      }
      return result;
    },
  } });
  try {
    const session = await harness.resumeSession();
    assert.equal((await selection(session, 'agent', 'triage')).status, 'completed');
    const disposal = settle(harness.instance.dispose());
    assert.equal(await entered.promise, 400);
    assert.equal(await disposal, 'opencode_instance_dispose_deadline_exceeded');
    await Promise.race([detached.promise, delay(1_000)]);
    await delay(125);
    const before = { aborted: signal?.aborted ?? false, reports: codes.filter((code) => RESTORE.test(code)), stored: await stored(harness.server().url) };
    answer.resolve();
    await until(() => codes.includes('opencode_settings_not_restored'), 'the refusal to be reported');
    assert.deepEqual(before, { aborted: false, reports: ['opencode_setting_unconfirmed'], stored: 'triage' });
  } finally {
    answer.resolve();
    await harness.dispose().catch(() => undefined);
  }
});

test('review 31 A P1-3: a selection accepted after close\'s deadline on a session following OpenCode\'s own agent, its catalog unread, is never reported restored', { timeout: 8_000 }, async () => {
  const [entered, answer] = [Promise.withResolvers<number>(), Promise.withResolvers<void>()];
  const codes: string[] = [];
  let catalogSlow = false;
  const row = (RECORDED.sessions as Record<string, { id: string; model?: unknown }>)[SESSION_PATH.split('/').at(-1)!]!;
  const recordings = { ...RECORDED, sessions: { ...RECORDED.sessions, [row.id]: { id: row.id, model: row.model } } };
  const harness = await createOpenCodeAttachHarness(recordings as never, { options: {
    limits: { serverStartTimeoutMs: 600, requestTimeoutMs: 1_800 },
    onDiagnostic: ({ reasonCode }) => { codes.push(reasonCode); },
    async fetch(url, init) {
      const result = await nativeFetch(url, init);
      if (agentPost(url, init, 'triage')) {
        entered.resolve(result.status);
        await answer.promise;
      }
      if (catalogSlow && new URL(String(url)).pathname === '/api/config') await delay(4_000, undefined, { signal: init?.signal ?? undefined });
      return result;
    },
  } });
  try {
    const session = await harness.resumeSession();
    assert.equal(await stored(harness.server().url), undefined);
    const selected = selection(session, 'agent', 'triage').catch((error: unknown) => error);
    assert.equal(await entered.promise, 204);
    assert.equal(await settle(session.close({ reason: 'idle' })), 'opencode_close_deadline_exceeded');
    catalogSlow = true;
    const retry = settle(session.close({ reason: 'idle' }));
    answer.resolve();
    await selected;
    await retry;
    await until(() => codes.includes('opencode_default_not_restored'), 'the default not restored to be reported');
    assert.deepEqual({ stored: await stored(harness.server().url), writes: agents(harness), reports: codes.filter((code) => RESTORE.test(code)) },
      { stored: 'triage', writes: ['triage'], reports: ['opencode_setting_unconfirmed', 'opencode_default_not_restored'] });
  } finally {
    answer.resolve();
    await harness.dispose().catch(() => undefined);
  }
});
