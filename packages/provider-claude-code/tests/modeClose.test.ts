// ------------------------------------------------------------------------------------------------
//                modeClose.test.ts - Close and stop around a plan turn's first write (checklist 7)
// ------------------------------------------------------------------------------------------------
// A plan turn whose setter Claude has not answered when close begins: the write counts as possibly
// applied, so the mode found goes back before close hands Claude Code's query back. A stop or close
// before the turn's first write leaves its plan change unsent: nothing is written for it and nothing is
// restored, and the member's selection stands for the turns after it. The turn is held while it
// composes its prompt (an image part's file check waits), so the stop or close lands after the turn
// entered and before its `plan` setter. Each write is handed to the SDK in the step that decides it, so
// at whatever microtask a close or an abort lands, nothing but close's own restore reaches the SDK after it.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fsPromises, { readFile, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';

import { parseAgentTurnId } from '@agen-ai/agent-protocol';

import { openDriverInstance, openTestSession } from './support/harness.js';
import { launched, modes, outcome, run, select, turns, type Opened } from './support/planPeer.js';
import { drain, openRealPeer, until, userFramesIn } from './support/realPeer.js';

/** Paths whose next `lstat` (the image check's first read) waits: the turn is then composing its prompt. */
const held = new Map<string, Readonly<{ reached: () => void; gate: Promise<void> }>>();
const lstat = fsPromises.lstat;
fsPromises.lstat = (async (path: Parameters<typeof lstat>[0], ...rest: unknown[]) => {
  const hold = held.get(String(path));
  if (hold) {
    held.delete(String(path));
    hold.reached();
    await hold.gate;
  }
  return (lstat as (...args: unknown[]) => unknown)(path, ...rest);
}) as typeof lstat;
syncBuiltinESMExports();

test('close during a plan turn\'s entry writes the mode found back before the query is handed back, whenever Claude answers plan', { timeout: 30_000 }, async (t) => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  t.after(async () => release());
  let writes = 0;
  // Without the registry, whose own guard refuses operations once close was asked, so the provider's close order is the one tested.
  const { instance, directory, sdk } = await openDriverInstance(t, ['native-turn'], {},
    { holdReads: (action) => (action === 'setPermissionMode' && ++writes === 1 ? held : undefined) });
  const { session } = await openTestSession(instance as never, directory);
  const entering = session.startTurn({ turnId: parseAgentTurnId('turn-plan'), interactionMode: 'plan', parts: [{ type: 'text', text: 'Go.' }] } as never)
    .outputs[Symbol.asyncIterator]().next().catch(() => undefined);
  await until(() => sdk.received.controls.some((control) => control.action === 'setPermissionMode'));
  const closed = session.close({ reason: 'shutdown' });
  release();
  await closed;
  await entering;
  const order = sdk.received.controls.flatMap((control) => (control.action === 'setPermissionMode' ? [`set:${String(control.args[0])}`]
    : control.action === 'close' ? ['close'] : []));
  assert.deepEqual(order, ['set:plan', 'set:default', 'close']);
});

/** A plan turn with an image, held while it composes its prompt: `composing` resolves once it waits, `release` lets it go on. */
async function holdComposing(opened: Opened, directory: string, id: string, signal?: AbortSignal) {
  const png = await readFile(new URL('../scripts/spike/red.png', import.meta.url));
  const path = join(directory, `${id}.png`);
  await writeFile(path, png);
  let reached!: () => void;
  let release!: () => void;
  const composing = new Promise<void>((resolve) => { reached = resolve; });
  held.set(path, { reached, gate: new Promise<void>((resolve) => { release = resolve; }) });
  const ended = drain(opened.startTurn({ turnId: parseAgentTurnId(id), interactionMode: 'plan', ...(signal ? { signal } : {}), parts: [
    { type: 'text', text: 'Go.' },
    { type: 'image', source: { type: 'local_file', path, sha256: createHash('sha256').update(png).digest('hex'), mediaType: 'image/png',
      byteSize: png.byteLength, widthPixels: 16, heightPixels: 16 } },
  ] } as never).outputs[Symbol.asyncIterator]()).catch(() => []);
  await composing;
  return { release, ended };
}

for (const selected of ['acceptEdits', undefined]) {
  test(`close before a plan turn's first write writes nothing for it: ${selected ? `the member's ${selected} is the last write`
    : 'a mode following Claude\'s default is never written'}`, { timeout: 30_000 }, async (t) => {
    const { session, traffic, directory } = await openRealPeer(t, { responses: { initialize: [launched('default')] }, steps: [] }, {}, true);
    const opened = await session();
    if (selected) assert.equal((await select(opened, selected)).status, 'completed');
    const turn = await holdComposing(opened, directory, 'turn-plan');
    const closed = opened.close({ reason: 'shutdown' });
    turn.release();
    await closed;
    await turn.ended;
    assert.deepEqual(await modes(traffic), selected ? [selected] : []);
    assert.equal(userFramesIn(await traffic()).length, 0);
  });
}

test('a plan turn composing while close waits on an earlier plan turn\'s restore never writes plan', { timeout: 30_000 }, async (t) => {
  // Claude never answers the first plan turn's setter or its restore (the script's first step never completes): canceled after its
  // setter, that turn's restore decides within the grace, and close waits on it while the second plan turn finishes composing.
  const { session, traffic, directory } = await openRealPeer(t, { responses: { initialize: [launched('default')] }, steps: [
    { awaitControl: 'never_sent' }, { respond: 'set_permission_mode' }, { respond: 'set_permission_mode' },
  ] }, { limits: { interruptGraceMs: 5_000 } }, true);
  const opened = await session();
  const controller = new AbortController();
  const first = drain(opened.startTurn({ turnId: parseAgentTurnId('turn-plan-1'), interactionMode: 'plan', parts: [{ type: 'text', text: 'Go.' }],
    signal: controller.signal } as never).outputs[Symbol.asyncIterator]()).catch(() => []);
  await until(async () => (await modes(traffic)).length === 1);
  controller.abort(new Error('the application canceled the turn'));
  await first;
  await until(async () => (await modes(traffic)).length === 2);
  const second = await holdComposing(opened, directory, 'turn-plan-2');
  const closed = opened.close({ reason: 'shutdown' });
  second.release();
  await second.ended;
  await closed;
  assert.deepEqual(await modes(traffic), ['plan', 'default'], 'the first turn\'s setter and restore, and no setter for the second');
});

for (const when of ['before', 'once'] as const) {
  test(`a selection asked ${when === 'before' ? 'in the instant before close begins is written in that step, and settled by Claude\'s answer'
    : 'once close began is refused, never written'}`, { timeout: 30_000 }, async (t) => {
    const { session, traffic } = await openRealPeer(t, { responses: { initialize: [launched('default')] }, steps: [] }, {}, true);
    const opened = await session();
    if (opened.configuration.kind !== 'selectable') return assert.fail('Claude Code settings are selectable');
    const catalog = await opened.configuration.listConfiguration();
    const field = catalog.fields.find((entry) => entry.key === 'permission_mode')!;
    const ask = () => opened.configuration.kind === 'selectable' && opened.configuration.applyConfigurationSelection({ selection: {
      key: 'permission_mode', expectedCatalogRevision: catalog.revision, expectedFieldRevision: field.revision,
      value: { fieldKind: 'single_select', optionId: 'acceptEdits' } } } as never);
    const applied = when === 'before' ? ask() : undefined;
    const closed = opened.close({ reason: 'shutdown' });
    const result = await (applied || ask());
    await closed;
    if (!result) return assert.fail('the selection was taken');
    if (when === 'before') assert.equal(result.status, 'completed', 'Claude answered it after close began, and its answer settles it');
    else assert.deepEqual([result.status, (result as { error?: { code?: string } }).error?.code], ['failed', 'claude_code_session_closed'], 'refused because the session stopped: the session\'s stop');
    assert.deepEqual(await modes(traffic), when === 'before' ? ['acceptEdits'] : []);
  });
}

for (const stop of ['abort', 'interrupt'] as const) {
  test(`a plan turn stopped (${stop}) before its first write writes nothing for it: the member's selection stands, and the next plan turn returns to it`,
    { timeout: 30_000 }, async (t) => {
      const { session, traffic, directory } = await openRealPeer(t, { responses: { initialize: [launched('default')] }, steps: turns(1) }, {}, true);
      const opened = await session();
      t.after(() => opened.close({ reason: 'shutdown' }));
      assert.equal((await select(opened, 'acceptEdits')).status, 'completed');
      const controller = new AbortController();
      const turn = await holdComposing(opened, directory, 'turn-stopped', controller.signal);
      if (opened.interruption.kind !== 'supported') return assert.fail('Claude Code turns are interruptible');
      const interrupted = stop === 'interrupt' ? opened.interruption.interruptTurn({ turnId: parseAgentTurnId('turn-stopped') } as never) : undefined;
      if (stop === 'abort') controller.abort(new Error('the application stopped the turn'));
      turn.release();
      await turn.ended;
      if (interrupted) assert.equal((await interrupted).status, 'completed');
      assert.deepEqual(await modes(traffic), ['acceptEdits'], 'nothing written for the stopped turn');
      assert.equal(outcome(await run(opened, 'turn-plan', 'plan')), 'completed');
      assert.deepEqual(await modes(traffic), ['acceptEdits', 'plan', 'acceptEdits']);
      assert.equal(userFramesIn(await traffic()).length, 1);
    });
}

/** A driver session whose SDK records, at each mode write it receives, whether `stopped()` held then. */
async function watched(t: Parameters<typeof openDriverInstance>[0], stopped: () => boolean) {
  const atWrite: boolean[] = [];
  const opened = await openDriverInstance(t, ['native-turn'], {}, {
    holdReads(action) {
      if (action === 'setPermissionMode') atWrite.push(stopped());
      return undefined;
    },
  });
  const { session } = await openTestSession(opened.instance as never, opened.directory);
  const writes = () => opened.sdk.received.controls.filter((frame) => frame.action === 'setPermissionMode').map((frame) => frame.args[0]);
  return { session, atWrite, writes };
}

test('at every microtask close may begin after a selection, no write reaches the SDK once it began; one never sent is not applied', { timeout: 60_000 }, async (t) => {
  for (let ticks = 0; ticks <= 6; ticks += 1) {
    let closing = false;
    const { session, atWrite, writes } = await watched(t, () => closing);
    if (session.configuration.kind !== 'selectable') return assert.fail('Claude Code settings are selectable');
    const catalog = await session.configuration.listConfiguration();
    const field = catalog.fields.find((entry) => entry.key === 'permission_mode')!;
    const selecting = session.configuration.applyConfigurationSelection({ selection: { key: field.key, expectedCatalogRevision: catalog.revision,
      expectedFieldRevision: field.revision, value: { fieldKind: 'single_select', optionId: 'acceptEdits' } } } as never);
    for (let tick = 0; tick < ticks; tick += 1) await Promise.resolve();
    closing = true;
    await session.close({ reason: 'shutdown' });
    const result = await selecting;
    assert.deepEqual(atWrite.filter(Boolean), [], `${ticks} microtask(s): nothing reaches the SDK once close began`);
    if (writes().length === 0) assert.equal(result.status, 'failed', `${ticks} microtask(s): a selection never sent is not applied`);
  }
});

test('at every microtask a plan turn may be aborted, its setter never reaches the SDK once it was; a turn whose setter never went out writes nothing', {
  timeout: 60_000 }, async (t) => {
  for (let ticks = 0; ticks <= 8; ticks += 1) {
    const controller = new AbortController();
    const { session, atWrite, writes } = await watched(t, () => controller.signal.aborted);
    const pending = session.startTurn({ turnId: parseAgentTurnId(`turn-aborting-${ticks}`), interactionMode: 'plan', parts: [{ type: 'text', text: 'Go.' }],
      signal: controller.signal } as never).outputs[Symbol.asyncIterator]().next().catch(() => undefined);
    for (let tick = 0; tick < ticks; tick += 1) await Promise.resolve();
    controller.abort(new Error('the application stopped the turn'));
    await pending;
    await session.close({ reason: 'shutdown' });
    // The setter went out before the abort (so its turn restores the mode found), or nothing was written at all.
    assert.deepEqual(writes().length === 0 ? [] : [writes()[0], atWrite[0]], writes().length === 0 ? [] : ['plan', false], `${ticks} microtask(s)`);
    assert.ok(writes().length === 0 || writes().length === 2, `${ticks} microtask(s): a sent setter is restored once: ${JSON.stringify(writes())}`);
  }
});
