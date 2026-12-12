// ------------------------------------------------------------------------------------------------
//                disposalReceipts.test.ts - An open restore receipt keeps its connection, and its outcome is reported once and as OpenCode answered (item 7, review 30 A)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { createOpenCodeAttachHarness } from './support/attachHarness.js';
import { until } from './support/harness.js';
import { settle } from './support/interruptibleTurn.js';
import { RECORDED, SESSION_PATH, selection, writes } from './support/lifecycleScene.js';
import { BACKGROUND_SERVICE_UNTRACED } from './support/outputProtection.js';

const nativeFetch = globalThis.fetch;
const agents = (harness: Parameters<typeof writes>[0]) => writes(harness, /\/agent$/u).map(({ body }) => (body as { agent?: string }).agent);
const restoring = (init: RequestInit | undefined, path: string) => init?.method === 'POST' && path === `${SESSION_PATH}/agent`
  && (JSON.parse(String(init.body)) as { agent?: string }).agent === 'build';
const stored = async (url: string) => ((await (await nativeFetch(new URL(SESSION_PATH, url))).json()) as { data: { agent?: string } }).data.agent;
const RESTORE_CODES = /^opencode_setting(?:_unconfirmed|s_(?:not_restored|restored_late))$/u;

for (const refused of [false, true]) {
  test(`review 30 A P4: disposal keeps the attachment until its open restore receipt is consumed (${refused ? 'refused' : 'accepted'})`, { timeout: 10_000 }, async () => {
    const [entered, releaseReceipt] = [Promise.withResolvers<number>(), Promise.withResolvers<void>()];
    const [attachmentEnded, consumed] = [Promise.withResolvers<string>(), Promise.withResolvers<void>()];
    const codes: string[] = [];
    const lateWrites: { operation: string | undefined; outcome: string | undefined; status: number | undefined }[] = [];
    const recorded = refused ? { ...RECORDED, rejectedAgents: ['build'], refusal: 400 } : RECORDED;
    const harness = await createOpenCodeAttachHarness(recorded as never, { options: {
      limits: { serverStartTimeoutMs: 400, requestTimeoutMs: 5_000 },
      onDiagnostic: ({ reasonCode, operation, outcome, status }) => {
        if (reasonCode === 'opencode_write_settled_unawaited') lateWrites.push({ operation, outcome, status });
        else if (reasonCode !== BACKGROUND_SERVICE_UNTRACED) codes.push(reasonCode);
      },
      async fetch(url, init) {
        const path = new URL(String(url)).pathname;
        if (path === '/event' || path.endsWith('/event')) {
          init?.signal?.addEventListener('abort', () => attachmentEnded.resolve('closed before receipt'), { once: true });
        }
        const result = await nativeFetch(url, init);
        if (restoring(init, path)) {
          entered.resolve(result.status);
          await releaseReceipt.promise;
          consumed.resolve();
        }
        return result;
      },
    } });
    try {
      const session = await harness.resumeSession();
      assert.equal((await selection(session, 'agent', 'triage')).status, 'completed');
      const disposal = settle(harness.instance.dispose());
      assert.equal(await entered.promise, refused ? 400 : 204);
      assert.equal(await disposal, 'opencode_instance_dispose_deadline_exceeded');
      const connection = await Promise.race([attachmentEnded.promise, delay(250, 'still open')]);
      const premature = [...codes];
      assert.deepEqual(lateWrites, []);
      releaseReceipt.resolve();
      await consumed.promise;
      const expected = refused ? 'opencode_settings_not_restored' : 'opencode_settings_restored_late';
      await until(() => codes.includes(expected), 'the restore diagnostics');
      await delay(100);
      // Close's restore report is the restore's one late report; the write's own stands in only for its server's exit
      // (the 09:45 reading, review 48 A).
      assert.deepEqual({ connection, premature, stored: await stored(harness.server().url), codes, writes: agents(harness), lateWrites }, {
        connection: 'still open', premature: ['opencode_setting_unconfirmed'], stored: refused ? 'triage' : 'build',
        codes: ['opencode_setting_unconfirmed', expected], writes: ['triage', 'build'], lateWrites: [],
      });
    } finally {
      releaseReceipt.resolve();
      await harness.dispose().catch(() => undefined);
    }
  });
}

for (const mode of ['accepted', 'refused', 'two-close-deadlines'] as const) {
  test(`review 30 A P5: a restore receipt answered after close's deadline is reported once and as OpenCode answered (${mode})`, { timeout: 12_000 }, async () => {
    const codes: string[] = [];
    const [entered, release] = [Promise.withResolvers<number>(), Promise.withResolvers<void>()];
    const outcome = mode === 'refused' ? 'opencode_settings_not_restored' : 'opencode_settings_restored_late';
    const harness = await createOpenCodeAttachHarness({
      ...RECORDED, ...(mode === 'refused' ? { rejectedAgents: ['build'], refusal: 400 } : {}),
    } as never, { options: {
      limits: { serverStartTimeoutMs: 400, requestTimeoutMs: 5_000 },
      onDiagnostic: ({ reasonCode }) => { codes.push(reasonCode); },
      async fetch(url, init) {
        const result = await nativeFetch(url, init);
        if (restoring(init, new URL(String(url)).pathname)) {
          entered.resolve(result.status);
          await release.promise;
        }
        return result;
      },
    } });
    try {
      const session = await harness.resumeSession();
      assert.equal((await selection(session, 'agent', 'triage')).status, 'completed');
      const first = settle(session.close({ reason: 'idle' }));
      assert.equal(await entered.promise, mode === 'refused' ? 400 : 204);
      assert.equal(await first, 'opencode_close_deadline_exceeded');
      if (mode === 'two-close-deadlines') assert.equal(await settle(session.close({ reason: 'idle' })), 'opencode_close_deadline_exceeded');
      release.resolve();
      await until(() => codes.includes(outcome), 'the late setting receipt to be reported');
      assert.equal(await settle(session.close({ reason: 'idle' })), 'closed');
      assert.deepEqual({ reports: codes.filter((code) => RESTORE_CODES.test(code)), stored: await stored(harness.server().url), writes: agents(harness) }, {
        reports: ['opencode_setting_unconfirmed', outcome], stored: mode === 'refused' ? 'triage' : 'build', writes: ['triage', 'build'],
      });
    } finally {
      release.resolve();
      await harness.dispose().catch(() => undefined);
    }
  });
}

for (const status of [204, 400]) {
  test(`public disposal observes a restore answered after its internal close deadline (HTTP ${status})`, { timeout: 10_000 }, async () => {
    const entered = Promise.withResolvers<number>();
    const release = Promise.withResolvers<void>();
    const lateWrites: (string | undefined)[] = [];
    const harness = await createOpenCodeAttachHarness({
      ...RECORDED, ...(status === 400 ? { rejectedAgents: ['build'], refusal: status } : {}),
    }, { options: {
      limits: { closeTimeoutMs: 300, disposeTimeoutMs: 2500, serverStartTimeoutMs: 1500 },
      onDiagnostic: ({ reasonCode, operation }) => {
        if (reasonCode === 'opencode_write_settled_unawaited') lateWrites.push(operation);
      },
      async fetch(url, init) {
        const answer = await nativeFetch(url, init);
        if (restoring(init, new URL(String(url)).pathname)) {
          entered.resolve(answer.status);
          await release.promise;
        }
        return answer;
      },
    } });
    try {
      const session = await harness.resumeSession();
      assert.equal((await selection(session, 'agent', 'triage')).status, 'completed');
      const disposal = settle(harness.instance.dispose());
      assert.equal(await entered.promise, status);
      assert.equal(await Promise.race([disposal, delay(600, 'still waiting')]), 'still waiting');
      release.resolve();
      assert.deepEqual({ disposal: await disposal, lateWrites, writes: agents(harness), stored: await stored(harness.server().url) }, {
        disposal: 'closed', lateWrites: [], writes: ['triage', 'build'], stored: status === 204 ? 'build' : 'triage',
      });
    } finally {
      release.resolve();
      await harness.dispose().catch(() => undefined);
    }
  });
}
