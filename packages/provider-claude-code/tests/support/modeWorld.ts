// ------------------------------------------------------------------------------------------------
//                modeWorld.ts - The mode controller against a fake Claude Code with 2.1.328's mode rules (checklist 7)
// ------------------------------------------------------------------------------------------------
// The fake Claude applies writes in the order it reads them, as the mode Claude applies (a `--help`
// alias is renamed: `manual` is `default`); it answers a write and then reports the change it made, and
// a write that changes nothing reports nothing; with a model switch pending it holds `auto` and, once a
// later write comes, answers it success unapplied; it changes its own mode during a turn (the member
// answering its plan dialog, or choosing a mode in it, which reaches Claude through its callback), and
// names its mode in each turn's init frame. A step either calls the controller as the runtime does or is
// Claude acting, and the steps that stop a turn or begin close may come a few microtasks after an ask,
// before anything settles. A report reaches the controller before its write's answer, right after it,
// or late (just before Claude's next frame of another kind); an answer's acknowledgement may also reach
// the controller only after Claude's own change that followed its report. A plan turn's prompt may wait
// on the configuration read while the member selects. What should happen comes from Claude's own state
// and answers (support/modeWorldEvidence.ts follows what its frames have shown), never from the controller.

import { createClaudeCodeModes, type ClaudeCodeModeAnswer, type ClaudeCodeModeRestore } from '../../src/node/session/modes.js';
import { createEvidence, type Origin, type Sent } from './modeWorldEvidence.js';
import { CLAUDE_CODE_MODES, GRACE_MS, type Policy, type Standing, type WorldResult, type WorldStep } from './modeWorldSteps.js';

export { GRACE_MS, POLICIES, type Policy, type Standing, type WorldResult, type WorldStep } from './modeWorldSteps.js';

/** Claude's own rule (2.1.328's `Ck`), kept here rather than taken from the provider: `manual` is applied as `default`. */
const claudeCodeAppliedMode = (mode: string) => (mode === 'manual' ? 'default' : mode);

interface Selection { readonly closing: boolean; sent?: Sent; answer?: ClaudeCodeModeAnswer; decidedBeforeClose?: boolean }
/** `unsent`: the turn's plan change never went out (stopped or closed before its setter, or not plannable), so nothing is to be undone. */
interface Release { restore?: Sent; gaveWay: boolean; graced: false | 'unsent' | 'unanswered'; unsent: boolean; outcome?: ClaudeCodeModeRestore }
/** `owed`: the turn asked for its setter, and the controller has neither sent it nor answered without it; `lost`: plan mode was taken from it. */
interface Turn {
  answer?: string; entering: boolean; planned: boolean; owed: boolean; dispatched: boolean; released: boolean; stopped: boolean;
  refused: boolean; lost: boolean; release?: Release;
}
type Timers = { mock: { timers: { tick: (ms: number) => void } } };

const flush = () => new Promise((resolve) => setImmediate(resolve));
const microtasks = async (count: number) => { for (let tick = 0; tick < count; tick += 1) await Promise.resolve(); };
const chosen = (sent: Sent) => sent.origin === 'member' || sent.origin === 'dialog';

/** Runs `steps`; with `drain`, the plan turn is released, Claude answers everything, every grace runs out and a last init frame comes. */
export async function runWorld(t: Timers, launch: string, steps: readonly WorldStep[], policy: Policy,
  options: Readonly<{ switching?: boolean; drain?: boolean; learning?: boolean }> = {}): Promise<WorldResult> {
  let mode = launch;
  let intent = launch;
  let switching = options.switching === true;
  let closed = false;
  let closing = false;
  let abandoned = false;
  let known = launch;
  const counts = { afterClose: 0, strayRestores: 0, unsentRestores: 0, closingWrites: 0, lateSetters: 0, wrongPlans: 0, outside: 0, refused: 0 };
  /** A plan turn was released before its setter and no setter was sent since. */
  let unsent = false;
  /** Who is asking for a write: a selection or a plan setter writes in the step that asks; any other write is a restore (or a re-apply). */
  let origin: Origin = 'restore';
  let turn: Turn | undefined;
  const writes: string[] = [];
  const sentAll: Sent[] = [];
  const evidence = createEvidence(sentAll, launch);
  const queue: Sent[] = [];
  const late: Sent[] = [];
  /** Answers given and reported, whose acknowledgement has not reached the controller yet. */
  const acks: { overtaken: Sent[]; sent: Sent; accept: boolean }[] = [];
  const releases: Release[] = [];
  const selections: Selection[] = [];
  /** Selections asked and not yet written, in order: a member write is the oldest one's. */
  const unwritten: Selection[] = [];
  const unconfirmedApplied = () => sentAll.some((sent) => chosen(sent) && sent.applied === true && sent.decided === 'grace');
  const modes = createClaudeCodeModes({
    write: (target) => new Promise<void>((resolve, reject) => {
      // A plan setter may go out after the step that asked for it, once the selections before it are decided.
      const who: Origin = origin !== 'restore' ? origin : target === 'plan' && turn?.owed ? 'plan' : 'restore';
      writes.push(target);
      if (closed) counts.afterClose += 1;
      if (who === 'restore' && target !== intent && !unconfirmedApplied()) counts.strayRestores += 1;
      // A restore after a turn released before its setter is wrong unless an earlier turn that sent its setter is still owed one.
      const owed = releases.some((entry) => !entry.unsent && !entry.gaveWay && !entry.restore && entry.outcome === undefined);
      if (who === 'restore' && unsent && !owed) counts.unsentRestores += 1;
      if (closing && who !== 'restore') counts.closingWrites += 1;
      if (who === 'plan' && turn?.owed) {
        turn.owed = false;
        unsent = false;
        if (turn.stopped) counts.lateSetters += 1;
        if (!CLAUDE_CODE_MODES.has(intent)) counts.wrongPlans += 1;
        entered(turn);
      }
      const sent: Sent = { target, origin: who, held: claudeCodeAppliedMode(target) === 'auto' && switching, answered: false, reported: false,
        silent: false, awaiting: false, resolve, reject: () => reject(Object.assign(new Error('refused'), { errorClass: 'control_request_failed' })) };
      if (who === 'member') {
        const selection = unwritten.shift();
        if (selection) selection.sent = sent;
      }
      sentAll.push(sent);
      queue.push(sent);
      // A release's restore is the write it sends while undecided; a later one (an init frame's) is no release's.
      const owner = who === 'restore'
        ? releases.findLast((entry) => !entry.restore && !entry.gaveWay && !entry.unsent && entry.outcome === undefined) : undefined;
      if (owner) owner.restore = sent;
    }),
    writable: () => !closed, closing: () => closing, graceMs: () => GRACE_MS, changed: (next) => { known = next; },
    readable: (next) => CLAUDE_CODE_MODES.has(next), restorable: (next) => CLAUDE_CODE_MODES.has(next), unreadable: () => undefined,
  });
  modes.start(launch);
  /** A plan turn entered plan mode (its setter went out, or Claude showed plan already): an earlier turn's restore not yet sent gives way. */
  function entered(planTurn: Turn): void {
    planTurn.planned = true;
    for (const entry of releases) if (!entry.restore) entry.gaveWay = true;
  }
  /** `call` as `who`: the controller hands a selection or a plan setter to Claude in the step that asks for it. */
  const as = <T>(who: Origin, call: () => T): T => {
    origin = who;
    try { return call(); } finally { origin = 'restore'; }
  };

  const select = (choice: string) => {
    const selection: Selection = { closing };
    selections.push(selection);
    unwritten.push(selection);
    void as('member', () => modes.select(choice)).then((answered) => {
      selection.answer = answered;
      if (!selection.sent && unwritten.includes(selection)) unwritten.splice(unwritten.indexOf(selection), 1);
    });
  };
  /** Claude's report of `sent`'s change reaches the controller. */
  const deliver = (sent: Sent) => {
    modes.reported(sent.target);
    evidence.reported(sent.target);
  };
  const frames = () => { for (const sent of late.splice(0)) deliver(sent); };
  const init = () => {
    modes.snapshot(mode);
    evidence.init(mode);
  };
  /** Claude's truth for one write it answers success; `apply` false when it was overtaken. A choice of the member's is theirs once applied. */
  const truth = (sent: Sent, apply: boolean): boolean => {
    sent.answer = true;
    sent.applied = apply || mode === sent.target;
    sent.changed = apply && mode !== sent.target;
    if (chosen(sent) && sent.applied) intent = sent.target;
    if (chosen(sent) && sent.applied && sent.target !== 'plan' && turn) turn.lost = true;
    if (!sent.changed) return false;
    mode = sent.target;
    return true;
  };
  /** The controller takes the answers of `overtaken` and `sent`, in order; `sent`'s report reaches it per the policy. */
  const acknowledge = async (overtaken: readonly Sent[], sent: Sent, accept: boolean, reported: boolean) => {
    for (const entry of overtaken) entry.resolve();
    if (accept) sent.resolve();
    else sent.reject();
    await flush();
    for (const entry of overtaken) evidence.answered(entry);
    evidence.answered(sent);
    if (!reported && sent.changed && policy === 'after') deliver(sent);
    if (!reported && sent.changed && policy === 'late') late.push(sent);
  };
  /** Claude answers `sent` (and first, success unapplied, each write it overtook), then reports the change it made. */
  const answer = async (overtaken: Sent[], sent: Sent, accept: boolean, later = false) => {
    for (const entry of overtaken) truth(entry, false);
    const changed = accept && truth(sent, true);
    if (!accept) sent.answer = false;
    // Claude reports in order: any report still to come of an earlier write arrives first.
    if (changed && (policy === 'before' || later)) {
      frames();
      deliver(sent);
    }
    if (later) acks.push({ overtaken, sent, accept });
    else await acknowledge(overtaken, sent, accept, policy === 'before');
  };
  const next = async (accept: boolean, later = false) => {
    const at = queue.findIndex((sent) => !sent.held);
    if (at < 0) return;
    const overtaken = queue.splice(0, at);
    await answer(overtaken, queue.shift()!, accept, later);
  };
  const ackAll = async () => {
    for (const held of acks.splice(0)) await acknowledge(held.overtaken, held.sent, held.accept, true);
  };
  /** The runtime releases every turn as it ends; one whose plan change never went out has nothing to undo. */
  const release = () => {
    if (!turn || turn.released) return;
    turn.released = true;
    const entry: Release = { gaveWay: false, graced: false, unsent: turn.entering || !turn.planned };
    if (entry.unsent) unsent = true;
    turn.release = entry;
    releases.push(entry);
    void modes.release(turn).then((outcome) => { entry.outcome = outcome; });
  };
  /**
   * A release is undecided while Claude's frames have not shown what its restore did, or, before it sent one, while what any choice of the
   * member's did is unknown: the intent is theirs to decide, and a restore sent ahead of it would follow, and undo, a later selection.
   */
  const undecided = (entry: Release) => !entry.unsent && (entry.restore ? entry.restore.answer !== false && entry.restore.decided === undefined
    : !entry.gaveWay && sentAll.some((sent) => sent.origin === 'member' && sent.answer !== false && sent.decided === undefined));
  /** A grace runs out: as time passes, every frame Claude has written arrives first. */
  const grace = async () => {
    frames();
    await flush();
    for (const entry of releases) if (entry.outcome === undefined && undecided(entry)) entry.graced = entry.restore ? 'unanswered' : 'unsent';
    evidence.grace();
    t.mock.timers.tick(GRACE_MS);
  };
  /** The plan turn's prompt: written only while the turn still holds plan mode as Claude showed it; refused, the turn ends. */
  const prompt = () => {
    if (!turn || turn.answer !== 'accepted' || turn.dispatched || turn.released || turn.refused || closing) return;
    if (modes.holds(turn)) {
      turn.dispatched = true;
      if (mode !== 'plan') counts.outside += 1;
      frames();
      init();
      return;
    }
    turn.refused = true;
    if (mode === 'plan' && !turn.lost) counts.refused += 1;
    release();
  };

  for (const step of steps) {
    // Claude changes its mode itself, or applies a dialog's choice, only during a turn it is running (in this run's report timing).
    if ((step.do === 'native' || step.do === 'dialog') && (!turn?.dispatched || turn.released)) continue;
    if (step.do === 'select') select(step.choice);
    else if (step.do === 'enter') {
      turn = { entering: true, planned: false, owed: false, dispatched: false, released: false, stopped: false, refused: false, lost: false };
    } else if (step.do === 'plan') {
      const planTurn: Turn = turn?.entering && !turn.released ? turn
        : { entering: false, planned: false, owed: false, dispatched: false, released: false, stopped: false, refused: false, lost: false };
      planTurn.entering = false;
      planTurn.owed = true;
      planTurn.lost = false;
      turn = planTurn;
      // Plan mode is entered only over a mode one of Claude's choices applies, so it can be written back.
      void as('plan', () => modes.plan(planTurn)).then((answered) => {
        planTurn.owed = false;
        planTurn.answer = answered;
        if (answered === 'accepted' && !planTurn.planned) entered(planTurn);
        if (answered === 'unrestorable' && CLAUDE_CODE_MODES.has(intent)) counts.wrongPlans += 1;
      });
      if (step.stopAfter !== undefined) {
        await microtasks(step.stopAfter);
        planTurn.stopped = true;
        release();
      }
    } else if (step.do === 'answer') await next(step.accept, step.later);
    else if (step.do === 'ack') await ackAll();
    else if (step.do === 'switched') {
      // Claude applies a held write once the switch completes when it is the next one Claude has; behind another, it waits its turn.
      switching = false;
      const held = queue[0]?.held ? queue.shift() : undefined;
      for (const sent of queue) sent.held = false;
      if (held) await answer([], held, true);
    } else if (step.do === 'native') {
      frames();
      mode = step.mode;
      intent = step.mode;
      if (turn && step.mode !== 'plan') turn.lost = true;
      // A report Claude's own change makes, of the mode a write that changed nothing still waits with, cannot be told from that write's.
      for (const sent of sentAll) if (evidence.moving(sent) && sent.answer === true && !sent.applied && sent.target === step.mode) sent.confused = true;
      modes.reported(step.mode);
      evidence.reported(step.mode);
    } else if (step.do === 'dialog') {
      frames();
      const sent: Sent = { target: claudeCodeAppliedMode(step.mode), origin: 'dialog', held: false, answered: false, reported: false, silent: false,
        awaiting: false, resolve: () => undefined, reject: () => undefined };
      sentAll.push(sent);
      modes.delivered(step.mode);
      const changed = truth(sent, true);
      evidence.answered(sent);
      if (changed && policy === 'late') late.push(sent);
      else if (changed) deliver(sent);
    } else if (step.do === 'prompt') prompt();
    else if (step.do === 'release') {
      // The turn's end: Claude's result is a frame of another kind, so every report before it has arrived.
      frames();
      release();
    } else if (step.do === 'turn') {
      frames();
      init();
    } else if (step.do === 'close') {
      if (step.queued !== undefined) {
        select(step.queued);
        await microtasks(step.ticks ?? 0);
      }
      closing = true;
      // The runtime's close: a turn running after its prompt is interrupted; Claude's result ends it, or close ends it unsettled.
      if (turn?.dispatched && !turn.released && !step.settles) {
        turn.released = true;
        abandoned = true;
        modes.abandon(turn);
      } else release();
      void modes.close().then(() => {
        closed = true;
        for (const selection of selections) selection.decidedBeforeClose ??= selection.sent?.decided !== undefined;
      });
    } else await grace();
    await flush();
    // The plan turn's prompt follows Claude's showing plan mode, unless it waits on the configuration read; Claude's init frame follows it.
    if (!options.learning) prompt();
    await flush();
  }
  const standing: Standing = {
    answerable: acks.length === 0 && queue.some((sent) => !sent.held), held: queue.some((sent) => sent.held),
    running: turn !== undefined && !turn.released, entering: turn?.entering === true && !turn.released,
    dispatched: turn?.dispatched === true && !turn.released,
    quiescent: queue.length === 0 && late.length === 0 && acks.length === 0, closing, acking: acks.length > 0,
    waiting: options.learning === true && turn?.answer === 'accepted' && !turn.dispatched && !turn.released && !turn.refused && !closing,
  };
  if (options.drain) {
    await ackAll();
    release();
    for (let round = 0; round < 3; round += 1) {
      switching = false;
      for (const held of queue) held.held = false;
      while (queue.length > 0) await next(true);
      frames();
      await flush();
      if (round === 1) await grace();
      // A last turn's init frame; a write it leads to is answered in the next round.
      if (round > 0 && !closing) init();
      await flush();
    }
  }
  return { writes, ...expectations(releases, selections, sentAll, undecided), known, mode, intent, standing, afterClose: counts.afterClose,
    strayRestores: counts.strayRestores, unsentRestores: counts.unsentRestores, closingWrites: counts.closingWrites, lateSetters: counts.lateSetters,
    promptsOutsidePlan: counts.outside, promptsRefused: counts.refused, wrongPlans: counts.wrongPlans, unknowable: unconfirmedApplied(), abandoned };
}

/** Each release's and selection's outcome as Claude's answers, its frames and the graces make it. */
function expectations(releases: readonly Release[], selections: readonly Selection[], sentAll: readonly Sent[], undecided: (entry: Release) => boolean) {
  const outcomes = releases.map((entry) => entry.outcome ?? 'pending');
  const expected = releases.map((entry): ClaudeCodeModeRestore | 'pending' => {
    if (entry.graced) return entry.graced;
    if (undecided(entry)) return 'pending';
    const restore = entry.restore;
    if (!restore) return 'unchanged';
    if (restore.answer === false) return 'refused';
    return restore.decided === 'evidence' && restore.applied ? 'restored' : 'unanswered';
  });
  // A selection is reported applied only when Claude's frames showed it applied. An overtaken one followed by a write of the same mode
  // Claude applied, or by Claude's own change to that mode, is the exception: that report names the same mode and this one's own may
  // come late, so the two cannot be told apart, and the mode in effect (and the member's intent) is that mode either way.
  const twin = (sent: Sent) => sent.confused === true || sentAll.slice(sentAll.indexOf(sent) + 1).some((later) => chosen(later)
    && later.applied === true && later.target === sent.target);
  const verdicts = selections.flatMap((selection, index) => {
    const sent = selection.sent;
    const known: readonly ClaudeCodeModeAnswer[] = !sent ? ['closed'] : sent.answer === undefined || sent.decided === undefined ? ['unconfirmed']
      : sent.answer === false ? ['refused'] : sent.decided === 'grace' ? ['unconfirmed'] : sent.applied ? ['accepted']
        : twin(sent) ? ['unapplied', 'accepted'] : ['unapplied'];
    const allowed = sent && selection.decidedBeforeClose === false && !known.includes('unconfirmed') ? [...known, 'unconfirmed' as const] : known;
    return selection.answer !== undefined && allowed.includes(selection.answer) ? []
      : [`selection ${index + 1}${selection.closing ? ' (asked once close began)' : ''}: ${selection.answer ?? 'undecided'}, Claude's frames make ${allowed.join(' or ')}`];
  });
  return { outcomes, expected, selections: verdicts };
}
