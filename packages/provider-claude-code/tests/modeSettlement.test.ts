// ------------------------------------------------------------------------------------------------
//                modeSettlement.test.ts - Each mode write settled by the mode Claude Code shows (checklist 7)
// ------------------------------------------------------------------------------------------------
// The SDK's setter returns nothing of Claude's reply, and Claude answers a write that changes its mode
// before it reports the change: a selection is completed, a plan turn's prompt unlocked and a restore
// counted only once Claude's own frames show the mode, and an answer alone never moves the mode the
// catalog shows. tests/modeController.test.ts enumerates the interleavings; these are single schedules.

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import { claudeCodeReadsMode, claudeCodeSetsMode } from '../src/node/permissionModes.js';
import { createClaudeCodeModes, type ClaudeCodePlanAnswer } from '../src/node/session/modes.js';
import { GRACE_MS } from './support/modeWorld.js';

/** 2.1.328's `--permission-mode` choices. */
const CHOICES = ['acceptEdits', 'auto', 'bypassPermissions', 'dontAsk', 'manual', 'plan'];
/** A mode a newer Claude Code might name, which no choice applies. */
const NEWER = 'acceptEdits_from_a_newer_release';
const settled = () => new Promise((resolve) => setImmediate(resolve));

/**
 * The controller over a fake Claude Code that answers each write when told, in order: `reports` `after` (as Claude does: the answer, then
 * the report of the change), `withheld` (applied, its report never comes), `none` (overtaken: answered success, unapplied) or a refusal.
 * With `auto`, each write is answered at once and reported.
 */
function fakeClaude(launch: string | undefined, options: Readonly<{ auto?: boolean; choices?: readonly string[] }> = {}) {
  let mode = launch;
  const writes: string[] = [];
  const pending: { target: string; resolve: () => void; reject: () => void }[] = [];
  const counts = { unread: 0, closing: false, shown: launch };
  const choices = options.choices ?? CHOICES;
  async function answer(reports: 'after' | 'withheld' | 'none' | 'refused' = 'after'): Promise<void> {
    const next = pending.shift()!;
    if (reports === 'refused') next.reject();
    else next.resolve();
    const changed = (reports === 'after' || reports === 'withheld') && next.target !== mode;
    if (changed) mode = next.target;
    await settled();
    if (changed && reports === 'after') {
      modes.reported(next.target);
      await settled();
    }
  }
  const modes = createClaudeCodeModes({
    write: (target) => new Promise<void>((resolve, reject) => {
      writes.push(target);
      pending.push({ target, resolve, reject: () => reject(Object.assign(new Error('refused'), { errorClass: 'control_request_failed' })) });
      if (options.auto) void answer();
    }),
    writable: () => true, closing: () => counts.closing, graceMs: () => GRACE_MS, changed: (next) => { counts.shown = next; },
    readable: (next) => claudeCodeReadsMode(next, choices), restorable: (next) => claudeCodeSetsMode(next, choices),
    unreadable: () => { counts.unread += 1; },
  });
  modes.start(launch);
  return { modes, writes, counts, answer, get mode() { return mode; } };
}
const track = (answered: Promise<ClaudeCodePlanAnswer>) => {
  const state: { outcome?: ClaudeCodePlanAnswer } = {};
  void answered.then((outcome) => { state.outcome = outcome; });
  return state;
};

test('a selection is handed to Claude in the step that asks for it and completed only once Claude reports it applied; once close began one is closed, never written', async () => {
  const claude = fakeClaude('default');
  const selected = track(claude.modes.select('acceptEdits'));
  assert.deepEqual(claude.writes, ['acceptEdits'], 'nothing can begin between the decision and the write');
  claude.counts.closing = true;
  claude.modes.reported('acceptEdits');
  await settled();
  assert.equal(selected.outcome, undefined, 'a report before the answer waits for the answer');
  await claude.answer('none');
  assert.equal(selected.outcome, 'accepted');
  assert.equal(await claude.modes.select('auto'), 'closed');
  assert.deepEqual(claude.writes, ['acceptEdits']);
});

test('an answer alone never completes a selection that changes the mode, nor moves the mode shown: Claude\'s report does', async () => {
  const claude = fakeClaude('default');
  const selected = track(claude.modes.select('acceptEdits'));
  const reportless = claude.answer('withheld');
  await reportless;
  assert.deepEqual([selected.outcome, claude.counts.shown], [undefined, 'default']);
  claude.modes.reported('acceptEdits');
  await settled();
  assert.deepEqual([selected.outcome, claude.counts.shown], ['accepted', 'acceptEdits']);
});

test('a selection naming the mode Claude shows, with nothing before it still to report, is completed at its answer: Claude reports nothing for it', async () => {
  const claude = fakeClaude('acceptEdits');
  const selected = track(claude.modes.select('acceptEdits'));
  await claude.answer('none');
  assert.equal(selected.outcome, 'accepted');
});

test('a selection Claude answers without showing a change is unconfirmed at the grace; reported later, it is the member\'s all the same', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const claude = fakeClaude('default');
  const selected = track(claude.modes.select('acceptEdits'));
  await claude.answer('withheld');
  t.mock.timers.tick(GRACE_MS);
  await settled();
  assert.deepEqual([selected.outcome, claude.counts.shown], ['unconfirmed', 'default'], 'never completed, and the catalog shows what Claude showed');
  claude.modes.reported('acceptEdits');
  const turn = {};
  const planned = claude.modes.plan(turn);
  await claude.answer();
  assert.equal(await planned, 'accepted');
  const released = claude.modes.release(turn);
  await settled();
  await claude.answer();
  assert.equal(await released, 'restored');
  assert.deepEqual(claude.writes, ['acceptEdits', 'plan', 'acceptEdits'], 'the plan turn returns to the selection Claude showed applied late');
});

test('a selection unconfirmed at its grace that an init frame then shows applied is the member\'s: nothing is written over it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const claude = fakeClaude('default');
  const selected = track(claude.modes.select('acceptEdits'));
  await claude.answer('withheld');
  t.mock.timers.tick(GRACE_MS);
  await settled();
  assert.equal(selected.outcome, 'unconfirmed');
  // A mode the provider does not read, reported while the selection's own report may still come, is not the intent.
  claude.modes.reported(NEWER);
  claude.modes.snapshot('acceptEdits');
  await settled();
  const turn = {};
  const planned = claude.modes.plan(turn);
  await claude.answer();
  assert.equal(await planned, 'accepted');
  const released = claude.modes.release(turn);
  await settled();
  await claude.answer();
  assert.equal(await released, 'restored');
  assert.deepEqual(claude.writes, ['acceptEdits', 'plan', 'acceptEdits'], 'the plan turn returns to the selection the init frame showed applied');
});

test('a selection a later write overtook is not applied: Claude answers it success, the later write\'s report comes first, the intent stays', async () => {
  const claude = fakeClaude('default');
  const selected = track(claude.modes.select('auto'));
  const turn = {};
  const planned = claude.modes.plan(turn);
  await claude.answer('none');
  assert.equal(selected.outcome, undefined, 'answered while a later write was out, so only Claude\'s reports decide it');
  await claude.answer();
  assert.equal(selected.outcome, 'unapplied');
  assert.equal(await planned, 'accepted');
  const released = claude.modes.release(turn);
  await settled();
  await claude.answer();
  assert.equal(await released, 'restored');
  assert.deepEqual(claude.writes, ['auto', 'plan', 'default'], 'the plan turn returns to the mode found, never to the selection Claude did not apply');
});

test('a plan turn\'s restore Claude answers without showing the mode is not counted restored: at the grace the turn warns', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const claude = fakeClaude('default');
  const turn = {};
  const planned = claude.modes.plan(turn);
  await claude.answer();
  assert.equal(await planned, 'accepted');
  assert.equal(claude.modes.holds(turn), true, 'Claude showed plan mode: the prompt may go out');
  const released = claude.modes.release(turn);
  await settled();
  await claude.answer('none');
  t.mock.timers.tick(GRACE_MS);
  assert.equal(await released, 'unanswered');
});

test('a mode the provider does not read, shown while its own write may still explain it, is not taken over: nothing is written over it, and the turn warns', async () => {
  const claude = fakeClaude('default');
  const turn = {};
  void claude.modes.plan(turn);
  await claude.answer('withheld');
  // Claude names a mode the provider does not read: it may be the plan write's own report under a new name, or another client's change.
  claude.modes.reported(NEWER);
  assert.equal(await claude.modes.release(turn), 'unowned');
  assert.deepEqual(claude.writes, ['plan'], 'whose mode it is cannot be confirmed, so the intent is not written over it');
});

test('a plan turn stopped while its setter waits on a selection\'s report never writes plan mode, even before its release runs', async () => {
  const claude = fakeClaude('default');
  const selected = track(claude.modes.select('acceptEdits'));
  await claude.answer('withheld');
  let live = true;
  const turn = {};
  const planned = track(claude.modes.plan(turn, () => live));
  live = false;
  claude.modes.reported('acceptEdits');
  await settled();
  assert.equal(selected.outcome, 'accepted');
  assert.deepEqual(claude.writes, ['acceptEdits'], 'the setter waited for the selection, and by then the turn had stopped');
  assert.equal(planned.outcome, 'closed');
});

test('a plan setter Claude answers is not plan mode until Claude reports it: the prompt waits', async () => {
  const claude = fakeClaude('default');
  const turn = {};
  const planned = track(claude.modes.plan(turn));
  await claude.answer('withheld');
  assert.deepEqual([planned.outcome, claude.modes.holds(turn)], [undefined, false]);
  claude.modes.reported('plan');
  await settled();
  assert.deepEqual([planned.outcome, claude.modes.holds(turn)], ['accepted', true]);
});

test('an acknowledgement that reaches the controller after Claude\'s own change never overwrites it', async () => {
  const claude = fakeClaude('default');
  const selected = track(claude.modes.select('acceptEdits'));
  // Claude applied and reported the selection, then changed to plan itself, before the SDK resolved the setter.
  claude.modes.reported('acceptEdits');
  claude.modes.reported('plan');
  await claude.answer('none');
  assert.equal(selected.outcome, 'accepted', 'Claude applied it');
  assert.equal(claude.counts.shown, 'plan', 'the mode Claude showed last');
  const turn = {};
  assert.equal(await claude.modes.plan(turn), 'accepted');
  assert.equal(await claude.modes.release(turn), 'unchanged');
  assert.deepEqual(claude.writes, ['acceptEdits'], 'plan mode is the member\'s own, so a plan turn writes nothing, and nothing after it');
});

test('a mode the member chooses in Claude\'s own dialog is theirs once Claude reports it: the plan turn\'s end writes nothing back', async () => {
  const claude = fakeClaude('default', { auto: true });
  const turn = {};
  assert.equal(await claude.modes.plan(turn), 'accepted');
  claude.modes.delivered('acceptEdits');
  assert.equal(claude.modes.holds(turn), true, 'until Claude shows the choice applied, plan mode holds');
  claude.modes.reported('acceptEdits');
  assert.equal(claude.modes.holds(turn), false);
  assert.equal(await claude.modes.release(turn), 'unchanged');
  assert.deepEqual(claude.writes, ['plan'], 'no setter duplicates the reply Claude\'s callback carried');
});

test('a no-op selection Claude answers after reporting the member\'s later dialog choice is older than that choice: the plan turn goes back to the dialog\'s mode', async () => {
  const claude = fakeClaude('acceptEdits');
  const selected = track(claude.modes.select('acceptEdits'));
  claude.modes.delivered('default');
  claude.modes.reported('default');
  await settled();
  await claude.answer('none');
  assert.equal(selected.outcome, 'accepted', 'it named the mode Claude showed when it was sent: applied, as a no-op');
  const turn = {};
  const planned = claude.modes.plan(turn);
  await claude.answer();
  assert.equal(await planned, 'accepted');
  const released = claude.modes.release(turn);
  await settled();
  await claude.answer();
  assert.equal(await released, 'restored');
  assert.deepEqual(claude.writes, ['acceptEdits', 'plan', 'default'], 'the dialog\'s choice is the later one');
});

test('with none of Claude\'s `--help` choices known, a plan turn is never entered: nothing shows a mode the provider can write back', async () => {
  const claude = fakeClaude('default', { auto: true, choices: [] });
  const turn = {};
  assert.equal(await claude.modes.plan(turn), 'unrestorable');
  assert.equal(await claude.modes.release(turn), 'unchanged');
  assert.deepEqual(claude.writes, []);
});

test('a write sent before close began is settled by Claude\'s answer and report when they come after close began, within the grace', async () => {
  const claude = fakeClaude('default');
  const selected = track(claude.modes.select('acceptEdits'));
  let closed = false;
  void claude.modes.close().then(() => { closed = true; });
  await settled();
  assert.deepEqual([selected.outcome, closed], [undefined, false], 'close waits for the outcome');
  await claude.answer();
  assert.deepEqual([selected.outcome, closed], ['accepted', true]);
});

test('once close began, a selection and a plan turn are never written; close\'s own restore is', async () => {
  const claude = fakeClaude('default', { auto: true });
  const turn = {};
  assert.equal(await claude.modes.plan(turn), 'accepted');
  claude.counts.closing = true;
  assert.equal(await claude.modes.select('acceptEdits'), 'closed');
  assert.equal(await claude.modes.plan({}), 'closed', 'even with Claude already in plan, no plan turn starts');
  assert.deepEqual(await claude.modes.close(), ['restored']);
  assert.deepEqual(claude.writes, ['plan', 'default'], 'the setter before close, then close\'s restore to the mode found');
});

test('once close began, an init frame naming another mode writes nothing back', async () => {
  const claude = fakeClaude('default', { auto: true });
  assert.equal(await claude.modes.select('acceptEdits'), 'accepted');
  claude.counts.closing = true;
  claude.modes.snapshot('default');
  await settled();
  assert.deepEqual(claude.writes, ['acceptEdits']);
});

test('a mode the provider does not read, reported while the member\'s write may still report, is never written back', async () => {
  const claude = fakeClaude('default');
  const selected = track(claude.modes.select('acceptEdits'));
  await claude.answer('withheld');
  claude.modes.reported(NEWER);
  claude.modes.snapshot('acceptEdits');
  await settled();
  assert.equal(selected.outcome, 'accepted', 'the init frame names its mode, after every report before it');
  const turn = {};
  const planned = claude.modes.plan(turn);
  await claude.answer();
  assert.equal(await planned, 'accepted');
  const released = claude.modes.release(turn);
  await settled();
  await claude.answer();
  assert.equal(await released, 'restored');
  assert.deepEqual(claude.writes, ['acceptEdits', 'plan', 'acceptEdits']);
  assert.equal(claude.counts.unread, 1);
});

test('a mode the provider does not read, reported while the member\'s write may still report, is not the intent when nothing later shows the write applied', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const claude = fakeClaude('default');
  const selected = track(claude.modes.select('acceptEdits'));
  await claude.answer('withheld');
  claude.modes.reported(NEWER);
  t.mock.timers.tick(GRACE_MS);
  await settled();
  assert.equal(selected.outcome, 'unconfirmed');
  const turn = {};
  const planned = claude.modes.plan(turn);
  await claude.answer();
  assert.equal(await planned, 'accepted', 'the intent is still the mode found, which a plan turn can write back');
  const released = claude.modes.release(turn);
  await settled();
  await claude.answer();
  assert.equal(await released, 'restored');
  assert.deepEqual(claude.writes, ['acceptEdits', 'plan', 'default']);
  assert.equal(claude.counts.unread, 1);
});

/** A plan turn from acceptEdits whose restore Claude answers and never shows applied; the grace runs out. */
async function unshownRestore(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const claude = fakeClaude('acceptEdits');
  const turn = {};
  const planned = claude.modes.plan(turn);
  await claude.answer();
  assert.equal(await planned, 'accepted');
  const released = claude.modes.release(turn);
  await settled();
  await claude.answer('none');
  t.mock.timers.tick(GRACE_MS);
  assert.equal(await released, 'unanswered');
  return claude;
}

test('an init frame showing a restore Claude never showed applied has the intent written back, once', async (t) => {
  const claude = await unshownRestore(t);
  claude.modes.snapshot('plan');
  await settled();
  assert.deepEqual(claude.writes, ['plan', 'acceptEdits', 'acceptEdits']);
});

test('an init frame naming a mode the provider does not read, while the provider\'s restore awaited its report, is never written over', async (t) => {
  const claude = await unshownRestore(t);
  claude.modes.snapshot(NEWER);
  await settled();
  assert.deepEqual(claude.writes, ['plan', 'acceptEdits']);
  assert.equal(claude.counts.unread, 1);
});

test('an init frame naming a mode the provider does not read is never written over: a plan turn is refused rather than replace it', async () => {
  const claude = fakeClaude('default', { auto: true });
  assert.equal(await claude.modes.select('acceptEdits'), 'accepted');
  claude.modes.snapshot(NEWER);
  assert.equal(await claude.modes.plan({}), 'unrestorable');
  assert.deepEqual(claude.writes, ['acceptEdits']);
  assert.equal(claude.counts.unread, 1);
});

test('a mode the provider does not read, changed to by Claude itself with no write pending, is the member\'s: a plan turn is refused', async () => {
  const claude = fakeClaude('default', { auto: true });
  claude.modes.reported(NEWER);
  assert.equal(await claude.modes.plan({}), 'unrestorable');
  assert.deepEqual(claude.writes, []);
  assert.equal(claude.counts.unread, 1);
});

test('a found mode the provider does not read is kept and reported, never replaced: a plan turn is refused and writes nothing', async () => {
  const claude = fakeClaude(NEWER, { auto: true });
  assert.equal(claude.counts.unread, 1);
  const turn = {};
  assert.equal(await claude.modes.plan(turn), 'unrestorable');
  assert.equal(await claude.modes.release(turn), 'unchanged');
  assert.deepEqual(claude.writes, []);
});

test('a mode Claude leaves plan for itself during a plan turn (its plan dialog, answered by the member) is kept: nothing is written back', async () => {
  const claude = fakeClaude('default', { auto: true });
  const turn = {};
  assert.equal(await claude.modes.plan(turn), 'accepted');
  claude.modes.reported('acceptEdits');
  assert.equal(await claude.modes.release(turn), 'unchanged');
  assert.deepEqual(claude.writes, ['plan']);
});

test('plan mode Claude entered for itself is the member\'s: a plan turn then writes nothing, and its end writes nothing back', async () => {
  const claude = fakeClaude('default', { auto: true });
  claude.modes.reported('plan');
  const turn = {};
  assert.equal(await claude.modes.plan(turn), 'accepted');
  assert.equal(await claude.modes.release(turn), 'unchanged');
  assert.deepEqual(claude.writes, []);
});

test('a plan turn never starts from a mode Claude did not name: there would be nothing to write back', async () => {
  const claude = fakeClaude(undefined, { auto: true });
  assert.equal(await claude.modes.plan({}), 'unfound');
  claude.modes.snapshot('acceptEdits');
  assert.equal(await claude.modes.plan({}), 'accepted');
  assert.deepEqual(claude.writes, ['plan']);
});
