// ------------------------------------------------------------------------------------------------
//                variantClose.test.ts - Close puts back a found pair with its variant left out where unlisted, and says so once (EP-20261205-001 D1, D2; MS003)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import type { OpenCodeProviderOptions } from '../src/node/index.js';
import { createOpenCodeHarness, OPENCODE_TEST_SESSION, openCodeSelectedConfiguration, openCodeTurn, runOpenCodeTurn, until } from './support/harness.js';
import { modelReads, modelWrites, nextModelRead, NOT_SENT, pair, SOL, TERRA, turns, withoutVariant } from './support/variantScene.js';

const SESSION_PATH = `/api/session/${OPENCODE_TEST_SESSION}`;
const SETTLEMENT = ['opencode_settings_restored_late', 'opencode_settings_not_restored', 'opencode_write_settled_unawaited'];
const KEPT = ['opencode_default_not_restored', 'opencode_setting_unreadable'];
const DEADLINE_LIMITS = { serverStartTimeoutMs: 2800, requestTimeoutMs: 1700, closeTimeoutMs: 900, disposeTimeoutMs: 6000 };
type Fetch = typeof globalThis.fetch;
const settled = (work: unknown) => Promise.resolve(work).then(() => 'resolved', (error: { reasonCode?: string; name?: string }) => error?.reasonCode ?? error?.name);

/**
 * Resumed on `held` (Terra with none) with Sol chosen and written at the first turn; then, when `dropped`, OpenCode's list drops
 * none from Terra (injected) before close reads it. Close's own requests pass through `fetch` once `closing` is set.
 */
async function closeScene(label: string, input: Readonly<{ dropped?: boolean; limits?: object; fetch?: (closing: () => boolean) => Fetch;
  extra?: Readonly<Record<string, unknown>> }> = {}) {
  const diagnostics: string[] = [];
  let closing = false;
  const options: OpenCodeProviderOptions = { limits: { serverStartTimeoutMs: 3500, requestTimeoutMs: 2400, ...input.limits },
    onDiagnostic: (row) => { diagnostics.push(row.reasonCode); }, ...(input.fetch ? { fetch: input.fetch(() => closing) } : {}) };
  const sessions = { [OPENCODE_TEST_SESSION]: { id: OPENCODE_TEST_SESSION, agent: 'build', model: pair(TERRA, 'none') } };
  const harness = await createOpenCodeHarness({ sessions, events: [turns(1, label)], modelChanges: [{ models: withoutVariant(TERRA, 'none') }],
    ...input.extra }, { native: true, options });
  const session = await harness.resumeSession(openCodeSelectedConfiguration([{ key: 'model', optionId: SOL }]));
  const before = modelReads(harness.requests);
  await runOpenCodeTurn(session, openCodeTurn('On Sol', '1'));
  await nextModelRead(harness.requests, before);
  if (input.dropped !== false) harness.armModelChange();
  return { harness, session, diagnostics, close: () => { closing = true; return settled(session.close({ reason: 'idle' })); } };
}

// Spec row: close. Peer: injected starting record and model list change.
test('close puts back the found Terra with OpenCode\'s default variant once none is unlisted, and reports the omission once, as no '
  + 'restore it could not make', async (t) => {
  const { harness, diagnostics, close } = await closeScene('close');
  t.after(harness.dispose);
  assert.equal(await close(), 'resolved');
  assert.deepEqual({ writes: modelWrites(harness.requests), reported: diagnostics.filter((code) => [NOT_SENT, ...SETTLEMENT, ...KEPT].includes(code)) },
    { writes: [pair(SOL, 'default'), pair(TERRA, 'default')], reported: [NOT_SENT] });
});

/** A `fetch` holding close's model write until `release`, once it reached OpenCode and OpenCode answered it. */
function heldModelWrite() {
  const [entered, released] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const fetch = (closing: () => boolean): Fetch => async (url, init) => {
    const answer = await globalThis.fetch(url, init);
    if (closing() && init?.method === 'POST' && new URL(String(url)).pathname === `${SESSION_PATH}/model`) {
      entered.resolve();
      await released.promise;
    }
    return answer;
  };
  return { fetch, entered: entered.promise, release: () => released.resolve() };
}

for (const closer of ['stays', 'disposal'] as const) {
  test(`a partial put-back OpenCode confirms after close's deadline is no late restoration (its write's own late report stands for its `
    + `settlement), and its omission is reported once (${closer === 'stays' ? 'close\'s caller receives the deadline result'
    : 'disposal waits for close\'s work and receives the settlement'})`, { timeout: 25_000 }, async (t) => {
    const held = heldModelWrite();
    const { harness, diagnostics, close } = await closeScene(`late-${closer}`, { limits: DEADLINE_LIMITS, fetch: held.fetch });
    t.after(async () => { held.release(); await harness.dispose(); });
    const closing = close();
    await held.entered;
    assert.equal(await closing, 'opencode_close_deadline_exceeded');
    const disposing = closer === 'disposal' ? settled(harness.instance.dispose()) : undefined;
    if (disposing) assert.equal(await Promise.race([disposing, delay(300, 'pending')]), 'pending', 'disposal waits for close\'s work');
    const before = diagnostics.length;
    held.release();
    if (disposing) assert.equal(await disposing, 'resolved');
    // Disposal receives the settlement itself: no report of it need follow.
    await until(() => diagnostics.slice(before).some((code) => code === NOT_SENT || SETTLEMENT.includes(code)), 'the put-back\'s report', 200)
      .catch(() => undefined);
    await delay(500);
    assert.deepEqual({ writes: modelWrites(harness.requests), unconfirmed: diagnostics.slice(0, before).includes('opencode_setting_unconfirmed'),
      after: diagnostics.slice(before).filter((code) => SETTLEMENT.includes(code)), omissions: diagnostics.filter((code) => code === NOT_SENT).length },
    { writes: [pair(SOL, 'default'), pair(TERRA, 'default')], unconfirmed: true, after: closer === 'stays' ? ['opencode_write_settled_unawaited'] : [],
      omissions: 1 });
  });
}

// Spec: close's omission survives a server lost during read-back and a reach that fails after the deadline. Peer: injected exit.
test('a close whose server exits during its normalized write\'s read-back, and is not reached again before its deadline, reports what it '
  + 'reports today and its omission once', { timeout: 20_000 }, async (t) => {
  let lost: Promise<void> | undefined;
  let wrote = false;
  const launches = () => harness.requests().filter((row) => row.kind === 'launch').map((row) => row.pid as number);
  const fetch = (closing: () => boolean): Fetch => async (url, init) => {
    const path = new URL(String(url)).pathname;
    if (closing() && init?.method === 'POST' && path === `${SESSION_PATH}/model`) wrote = true;
    else if (wrote && !lost && (init?.method ?? 'GET') === 'GET' && path === SESSION_PATH) {
      lost = (async () => {
        process.kill(launches().at(-1)!, 'SIGKILL');
        await until(() => diagnostics.includes('opencode_process_exited'), 'the server exited');
      })();
      await lost;
      throw new TypeError('OpenCode closed the connection');
    }
    return globalThis.fetch(url, init);
  };
  const { harness, diagnostics, close } = await closeScene('lost', { limits: { closeTimeoutMs: 900 }, fetch, extra: { failStartupAfter: 1 } });
  t.after(harness.dispose);
  const result = await close();
  await lost;
  // The put-back rejects once its last reach gives up, after close returned at its deadline.
  await until(() => diagnostics.includes('opencode_settings_not_restored') && diagnostics.includes(NOT_SENT), 'the put-back\'s reports').catch(() => undefined);
  await delay(300);
  assert.deepEqual({ result, writes: modelWrites(harness.requests), reported: diagnostics.filter((code) => [NOT_SENT, ...SETTLEMENT, 'opencode_setting_unconfirmed'].includes(code)) },
    { result: 'opencode_close_deadline_exceeded', writes: [pair(SOL, 'default'), pair(TERRA, 'default')],
      reported: ['opencode_setting_unconfirmed', 'opencode_settings_not_restored', NOT_SENT] });
});

test('a close whose read-back after its put-back is held past close\'s deadline and then fails reports exactly what the same close reports '
  + 'when nothing is left out (the control), plus the omission once', { timeout: 40_000 }, async () => {
  const reported: Record<string, Readonly<{ result: string | undefined; diagnostics: readonly string[]; write: unknown }>> = {};
  for (const dropped of [false, true]) {
    const [entered, released] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    let wrote = false;
    const fetch = (closing: () => boolean): Fetch => async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (closing() && init?.method === 'POST' && path === `${SESSION_PATH}/model`) wrote = true;
      else if (wrote && (init?.method ?? 'GET') === 'GET' && path === SESSION_PATH) {
        wrote = false;
        entered.resolve();
        await released.promise;
        return new Response('{}', { status: 500 });
      }
      return globalThis.fetch(url, init);
    };
    const { harness, diagnostics, close } = await closeScene(`unread-${dropped}`, { dropped, limits: DEADLINE_LIMITS, fetch });
    try {
      const closing = close();
      await entered.promise;
      const result = await closing;
      const before = diagnostics.length;
      released.resolve();
      await until(() => diagnostics.slice(before).some((code) => SETTLEMENT.includes(code)), 'the put-back\'s late report', 300).catch(() => undefined);
      await delay(500);
      reported[String(dropped)] = { result, diagnostics: [...diagnostics], write: modelWrites(harness.requests).at(-1) };
    } finally {
      released.resolve();
      await harness.dispose();
    }
  }
  const { false: control, true: omitting } = reported as Record<'false' | 'true', (typeof reported)[string]>;
  assert.deepEqual({ ...omitting, diagnostics: omitting.diagnostics.filter((code) => code !== NOT_SENT), write: control.write },
    { ...control, write: pair(TERRA, 'none') }, 'the same close and settlement reports');
  assert.deepEqual([control.result, control.diagnostics.includes('opencode_setting_unconfirmed'), omitting.write,
    omitting.diagnostics.filter((code) => code === NOT_SENT).length], ['opencode_close_deadline_exceeded', true, pair(TERRA, 'default'), 1]);
});
