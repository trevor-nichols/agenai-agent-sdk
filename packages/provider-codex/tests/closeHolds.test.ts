// ------------------------------------------------------------------------------------------------
//                closeHolds.test.ts - Each answer and exit a close and its disposal can wait on, held, lost or refused: both still return, and nothing goes unobserved - Dependencies: movedSession, sessionModelCodex
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { applySelection } from './support/effectiveConfigurationInstance.js';
import { movedSession, notRestored, writesAfter } from './support/movedSession.js';
import { settleWithin, waitUntil } from './support/providerExecutionReader.js';
import type { Received } from './support/sessionModelCodex.js';

const DEADLINE_MS = 400;
/** The close returns at its deadline whatever it waits on; this much later still counts as on time on a loaded machine. */
const SLACK_MS = 250;
/** Disposal ends each process within its grace and kill wait (600 and 100 ms), after the close it joins. */
const DISPOSAL_MS = DEADLINE_MS + 600 + 100 + 1_500;

const PRELUDES = ['moved', 'turn', 'compaction', 'reopen'] as const;
type Prelude = (typeof PRELUDES)[number];
const DEAF = 'held, the process deaf to shutdown';
const RACING = 'held, disposal racing the close';
const LOST = 'the process lost on it';
const REFUSED = 'refused while the turn runs';
const VARIANTS = ['held', DEAF, RACING, LOST, REFUSED] as const;
/** Every request gets each variant; only an interrupt is refused while its turn runs. */
const variantsOf = (request: string) => VARIANTS.filter((variant) => variant !== REFUSED || request.endsWith(' turn/interrupt'));

const unobserved: unknown[] = [];
const collect = (reason: unknown) => { unobserved.push(reason); };
process.on('unhandledRejection', collect);
test.after(() => { process.off('unhandledRejection', collect); });

/**
 * The prelude's session, its close begun under `hold`: before the close, a running turn, a running compaction or a
 * replacement still opening (its `initialize` held until the close begins) as `prelude` names.
 */
async function closing(t: TestContext, prelude: Prelude, hold: (frame: Received) => boolean) {
  const moved = await movedSession(t, DEADLINE_MS);
  const { world, session, turn } = moved;
  if (prelude === 'turn' || prelude === 'compaction') {
    world.turnsRun = true;
    void (prelude === 'turn' ? turn('running-at-close') : moved.compaction(() => undefined)).catch(() => undefined);
    await waitUntil(() => world.running() !== null, `the ${prelude} to run`);
  }
  if (prelude === 'reopen') {
    await applySelection(session, 'sandbox_mode', 'danger-full-access');
    world.hold = (frame) => frame.generation === 2 && frame.method === 'initialize';
    void turn('reopen-at-close').catch(() => undefined);
    await settleWithin(world.holding.promise, 'the replacement to start opening');
  }
  const cutoff = world.log.length;
  let seen = -1;
  const opening = world.held.splice(0);
  world.hold = (frame) => frame.seq >= cutoff && hold(frame) && (seen = frame.seq, true);
  const closed = Promise.resolve(session.close({ reason: 'other' }));
  for (const held of opening) held.release('accepted');
  return { ...moved, cutoff, closed, seenHeld: () => seen };
}

/** The requests Codex receives once a close of `prelude`'s session begins, with every one answered. */
async function closeRequests(t: TestContext, prelude: Prelude): Promise<string[]> {
  const { world, cutoff, closed } = await closing(t, prelude, () => false);
  await settleWithin(closed, 'the close');
  return world.log.slice(cutoff).flatMap((row) => row.kind === 'received' && row.id !== undefined ? [`${row.generation} ${row.method}`] : []);
}

for (const prelude of PRELUDES) {
  test(`after prelude ${prelude}: holding, losing or refusing each request the close sends, and each process's exit, the close and disposal still return`, async (t) => {
    const requests = await closeRequests(t, prelude);
    assert.ok(requests.some((request) => request.endsWith('thread/settings/update')), `the close restores: ${requests.join(', ')}`);
    const problems: string[] = [];
    let cases = 0;
    for (const [index, request] of requests.entries()) {
      for (const variant of variantsOf(request)) {
        cases += 1;
        await t.test(`${request} ${variant}`, async (each) => {
          const before = unobserved.length;
          let nth = -1;
          const run = await closing(each, prelude, () => ++nth === index);
          const { world, harness, closed, reasons, cutoff } = run;
          const began = performance.now();
          const answer = variant === LOST ? 'exit' : variant === REFUSED ? 'refused' : undefined;
          if (variant === DEAF || answer !== undefined) await waitUntil(() => run.seenHeld() >= 0, 'the request to be held');
          if (variant === DEAF) world.stubborn((world.log[run.seenHeld()] as Received).generation);
          if (answer !== undefined) world.held.shift()!.release(answer);
          const disposing = variant === RACING ? harness.dispose() : undefined;
          await settleWithin(closed, 'the close');
          const closedAfter = performance.now() - began;
          await settleWithin(disposing ?? harness.dispose(), 'the disposal', DISPOSAL_MS);
          await delay(20);
          const live = world.processes.filter(({ exited, codex }) => !exited && !codex.killed()).length;
          const landed = world.thread().approval === 'on-request' && notRestored(reasons) === 0;
          const label = `${request} (${variant})`;
          if (closedAfter > DEADLINE_MS + SLACK_MS) problems.push(`${label}: the close took ${Math.round(closedAfter)} ms`);
          if (variant === LOST || variant === REFUSED) {
            // Codex lost under the close's read or write is reached again through a process of its own, and a refused
            // interrupt is sent again until the turn ends: either way with time to spare.
            if (!landed) problems.push(`${label}: the close did not reach Codex again to restore`);
            const interrupts = writesAfter(world, cutoff).filter(([method]) => method === 'turn/interrupt').length;
            if (variant === REFUSED && interrupts < 2) problems.push(`${label}: the refused interrupt was not sent again`);
          } else {
            // Codex never answers: a close that returns early gave up with time left.
            if (closedAfter < DEADLINE_MS - 25) problems.push(`${label}: the close gave up after ${Math.round(closedAfter)} ms, with time left`);
            if (!landed && notRestored(reasons) + reasons.filter((reason) => reason === 'codex_settings_restore_unconfirmed').length !== 1) problems.push(`${label}: the moved setting was neither restored nor reported`);
          }
          // An owed interrupt stays owed until Codex ends the turn or its process's exit is observed.
          if (world.running() !== null) problems.push(`${label}: a native turn still runs after the disposal`);
          if (live > 0) problems.push(`${label}: ${live} process(es) outlived the disposal`);
          if (unobserved.length > before) problems.push(`${label}: ${unobserved.length - before} rejection(s) went unobserved`);
        });
      }
    }
    t.diagnostic(`${requests.length} requests (${requests.join(', ')}), ${cases} cases`);
    assert.deepEqual(problems, []);
  });
}

for (const prelude of ['turn', 'compaction'] as const) {
  test(`after prelude ${prelude}: each interrupt Codex refuses while its turn runs is sent again, and the restore lands`, async (t) => {
    let refusals = 2;
    const { world, closed, cutoff, reasons } = await closing(t, prelude, (frame) => frame.method === 'turn/interrupt' && refusals-- > 0);
    for (let refused = 0; refused < 2; refused += 1) {
      await waitUntil(() => world.held.length > 0, `interrupt ${refused + 1} to be held`);
      world.held.shift()!.release('refused');
    }
    await settleWithin(closed, 'the close');
    assert.deepEqual({
      interrupts: writesAfter(world, cutoff).filter(([method]) => method === 'turn/interrupt').length,
      approval: world.thread().approval, notRestored: notRestored(reasons),
    }, { interrupts: 3, approval: 'on-request', notRestored: 0 });
  });
}
