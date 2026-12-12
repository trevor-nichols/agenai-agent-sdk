// ------------------------------------------------------------------------------------------------
//                modes.ts - The session's one permission-mode controller (checklist 7)
// ------------------------------------------------------------------------------------------------
// Every write of Claude Code's permission mode goes through here, in order: the member's selections
// (and the modes they choose in Claude's own dialogs, which travel through Claude's callback), a plan
// turn's `plan` and the restore that ends it, each naming the mode Claude applies, never a `--help`
// alias (permissionModes.ts). Claude answers control requests in the order it reads them; a write that
// changes its mode is answered and then reported (a `status` frame), each change once, in order. A write
// that changes nothing reports nothing: Claude was there already, or a later write overtook it (2.1.328
// holds `auto` behind a pending model switch and answers it success, unapplied, once another write
// comes). The sender settles each write on the SDK's matched reply or observed exit. A successful reply
// acknowledges the write. To confirm it applied, the controller also needs the mode Claude shows: its
// report, or the mode already shown when no earlier write has a report to come. A report of a change
// belongs to the earliest write still waiting with that mode, and every write before that one changed
// nothing; a report no write waits for is a change Claude made itself (its plan
// dialog or tools, which the member answers); an init frame names Claude's mode once Claude has answered
// every write, after every report before it. The controller holds the mode Claude showed (only Claude's
// own frames move it) and the member's intent: the mode found at start, each selection Claude showed
// applied, and each change Claude made itself. A plan turn holds plan mode as a temporary override. Its rules:
// - a member's selection is theirs (the intent, ending a plan turn's override) once Claude acknowledged
//   it and showed it applied. A later write's report coming first, or an init frame naming another mode,
//   can show it unapplied. A successful reply without a report within the grace is unconfirmed, and a
//   later report or init can still show that it applied;
// - a plan turn's prompt goes out only while Claude shows plan mode and the turn holds it (or the member
//   chose plan themselves); the turn starts only from a mode one of Claude's `--help` choices applies,
//   once every selection before it is decided, so there is always a mode to write back, and one it
//   cannot read is never written over;
// - when the plan turn ends (its end, an interrupt, a cancel, close), the intent is written back once
//   every selection sent before it is decided (they decide the intent), if Claude may show another mode;
//   `restored` only once Claude shows it, and at the grace's end the restore is revoked, never sent later;
// - a mode Claude names that the provider does not read is reported and left as Claude named it;
// - close releases every plan turn still held and waits, within the same grace, for each release and
//   each write sent before it began; a turn Claude never settled is abandoned instead, as Claude Code is
//   ended next; once close begins only a restore goes out, and a selection, a plan setter or an init
//   frame's re-apply is answered `closed`, unsent; a restore still undecided when close returns keeps
//   its receipt open through Claude Code's shutdown, settled by Claude's answer and report or as
//   unconfirmed when Claude Code exits without them, and its outcome then reported;
// - each write is decided in the step that hands it to Claude, so nothing begins in between.

import type { ClaudeCodeWriteOwner } from './callerWait.js';
import { claudeCodeAppliedMode } from '../permissionModes.js';

/**
 * Claude's answer to one write: `unapplied` when Claude's frames show it changed nothing (a later write overtook it), `unconfirmed` when
 * Claude Code exited without a reply or did not show the outcome within the grace, `closed` when it was never sent because
 * the session can no longer write.
 */
export type ClaudeCodeModeAnswer = 'accepted' | 'refused' | 'unapplied' | 'unconfirmed' | 'closed';
/**
 * A plan turn's start: `unfound` when Claude never named its mode, `unrestorable` when that mode is one the provider cannot write back;
 * either way plan mode is not entered.
 */
export type ClaudeCodePlanAnswer = ClaudeCodeModeAnswer | 'unfound' | 'unrestorable';
/**
 * How a plan turn's end left the mode: `unanswered` when Claude did not confirm a sent restore within the grace, `unsent` when it
 * could not be dispatched before the grace or hand-back, `unowned` when Claude shows a mode the provider
 * does not read that a write of its own may still explain, so whose it is cannot be confirmed and nothing is written over it.
 */
export type ClaudeCodeModeRestore = 'restored' | 'refused' | 'unanswered' | 'unsent' | 'unowned' | 'unchanged';
/** Whether a plan turn's end may have left Claude in another mode than the member's: the turn or close warns. */
export const claudeCodeModeNotRestored = (outcome: ClaudeCodeModeRestore): outcome is 'refused' | 'unanswered' | 'unsent' | 'unowned' =>
  outcome === 'refused' || outcome === 'unanswered' || outcome === 'unsent' || outcome === 'unowned';

export function claudeCodeModeRestoreCode(outcome: ClaudeCodeModeRestore): string | undefined {
  if (!claudeCodeModeNotRestored(outcome)) return undefined;
  return outcome === 'unanswered' ? 'claude_code_mode_restore_unconfirmed' : 'claude_code_mode_not_restored';
}

export interface ClaudeCodeModesInput {
  /**
   * The sender's receipt for `setPermissionMode`. Success and `control_request_failed` come from the matched SDK reply.
   * The sender keeps a transport error pending until observed exit, when it rejects without a native reply.
   */
  readonly write: (mode: string, kind: Write['kind'], owners?: readonly [ClaudeCodeWriteOwner, ...ClaudeCodeWriteOwner[]], claimReport?: () => boolean) => Promise<unknown>;
  /** Whether a write may reach Claude now. */
  readonly writable: () => boolean;
  /** Close has begun: only a restore may still be written. */
  readonly closing: () => boolean;
  /** How long a write waits for Claude to show its outcome, and a plan turn's end for its restore. */
  readonly graceMs: () => number;
  /** The mode Claude showed changed. */
  readonly changed: (mode: string) => void;
  /** Whether the provider reads a mode Claude names (permissionModes.ts). */
  readonly readable: (mode: string) => boolean;
  /** Whether one of Claude's own choices applies the mode, so it can be written back (permissionModes.ts). */
  readonly restorable: (mode: string) => boolean;
  /** Claude named a mode the provider does not read. */
  readonly unreadable: () => void;
  /** A restore close left undecided settled afterwards, with this outcome. */
  readonly settledAfterClose?: (answer: ClaudeCodeModeAnswer) => void;
  /** Claude Code's observed end: once close began, a restore's receipt waits for Claude's report or this, never a timer. */
  readonly exited?: () => Promise<void>;
}

/** Whether a write's rejection is Claude's own answer refusing it, as the SDK marks an error control response. */
const refusedByClaude = (error: unknown) => (error as { errorClass?: unknown } | null)?.errorClass === 'control_request_failed';

interface Write {
  readonly target: string;
  claimReport?: () => boolean;
  /** `reapply`: an init frame showed the provider's own write unapplied, and the intent is written again. */
  readonly kind: 'select' | 'plan' | 'restore' | 'reapply';
  /** `unanswered`: Claude Code exited without a matched reply. */
  answer?: 'accepted' | 'refused' | 'unanswered';
  /** Its answer was taken, in send order. */
  settled: boolean;
  /** Claude's report of this write's change was taken. */
  reported: boolean;
  /** A later write's report came first, so this one changed nothing; `noop` when Claude showed its mode already. */
  silent: boolean;
  noop: boolean;
  /** Each mode Claude showed while this write was unanswered: one it changed nothing for was applied if Claude showed its mode then. */
  readonly shown: Set<string>;
  /** Answered success, and its report may still come. */
  awaiting: boolean;
  decided: boolean;
  outcome?: ClaudeCodeModeAnswer;
  /** The report count when Claude reported this write's change. */
  reportedAt?: number;
  timer?: ReturnType<typeof setTimeout>;
  readonly accepted: () => void;
  readonly done: (answer: ClaudeCodeModeAnswer) => void;
}

export type ClaudeCodeModes = ReturnType<typeof createClaudeCodeModes>;

export function createClaudeCodeModes(input: ClaudeCodeModesInput) {
  /** Claude's mode as Claude itself last showed it (a report, an init frame, the handshake), never as an answer suggests. */
  let observed: string | undefined;
  let intent: string | undefined;
  /** The plan turn holding plan mode. */
  let override: object | undefined;
  /** The plan turn whose end waits to write the intent back. */
  let restoring: object | undefined;
  /** Plan turns waiting for the selections before them to be decided, their setter not sent; and those entered, not yet released. */
  const asking = new Set<object>();
  const planned = new Set<object>();
  /** Releases still deciding. */
  const releasing = new Set<Promise<ClaudeCodeModeRestore>>();
  /** Every write in send order, until it is answered with no report still to come. */
  const writes: Write[] = [];
  /** Close has returned: a restore decided from now on is reported as settled after it. */
  let ended = false;
  /** Writes numbered in send order: the latest selection Claude applied is the intent, and the latest plan write the override. */
  let sent = 0;
  let chosen = 0;
  let overriding = 0;
  /** Reports counted in the order Claude sent them; `nativeAt`, the count at Claude's latest change of its own. */
  let seen = 0;
  let nativeAt = 0;
  const waiting: (() => void)[] = [];

  const show = (mode: string) => {
    if (observed === mode) return;
    observed = mode;
    for (const entry of writes) if (!entry.settled) entry.shown.add(mode);
    input.changed(mode);
  };
  const shownNow = () => new Set(observed === undefined ? [] : [observed]);

  /** A write that may have changed Claude's mode without a report yet, including one left unanswered at exit. */
  const moving = (entry: Write) => !entry.reported && !entry.silent && entry.answer !== 'refused'
    && (!entry.settled || entry.awaiting || entry.answer === 'unanswered');
  const deciding = () => writes.some((entry) => !entry.decided);
  const unanswered = () => writes.some((entry) => !entry.settled);
  /** A selection whose outcome is not known yet: it decides the intent a plan turn returns to. */
  const choosing = () => writes.some((entry) => entry.kind === 'select' && !entry.decided);
  /**
   * A selection Claude answered whose report may still come (bounded by its grace): a plan turn starts once it is decided. One still
   * unanswered names one of Claude's choices, so it can only make the intent one the plan turn can write back: the turn need not wait.
   */
  const confirming = () => writes.some((entry) => entry.kind === 'select' && entry.settled && !entry.decided);
  const wake = () => { for (const resolve of waiting.splice(0)) resolve(); };
  const until = async (done: () => boolean) => {
    while (!done()) await new Promise<void>((resolve) => { waiting.push(resolve); });
  };

  /**
   * A change Claude made itself: the member answered its dialog or tool, so the mode is theirs. A mode the provider does not read is
   * Claude's as named, and reported; while a write's report may still come it may be that report under a name the provider does not
   * know (as `default` is `manual`'s), so it is not made the intent.
   */
  const native = (mode: string) => {
    show(mode);
    nativeAt = seen;
    if (!input.readable(mode)) {
      input.unreadable();
      if (writes.some(moving)) return;
    }
    intent = mode;
    override = undefined;
  };

  function prune(): void {
    const pending = unanswered();
    for (let index = writes.length - 1; index >= 0; index -= 1) {
      const entry = writes[index]!;
      // A later acknowledged write may still need this evidence when deciding whether the displayed mode makes it a no-op.
      if (entry.settled && !entry.awaiting && !(pending && entry.answer === 'unanswered')) writes.splice(index, 1);
    }
    wake();
  }

  function decide(entry: Write, answer: ClaudeCodeModeAnswer): void {
    if (entry.decided) return;
    entry.decided = true;
    entry.outcome = answer;
    clearTimeout(entry.timer);
    // Reported before a change Claude then made itself, it is older than that change: applied, but the mode it set is not current.
    if (answer === 'accepted' && !(entry.reportedAt !== undefined && entry.reportedAt < nativeAt)) entry.accepted();
    entry.done(answer);
    if (ended && entry.kind === 'restore' && entry.claimReport?.()) input.settledAfterClose?.(answer);
    wake();
  }

  /** Once close began, a restore's receipt waits for Claude's report or Claude Code's observed end, never a timer. */
  function awaitExit(entry: Write, exited: Promise<void>): void {
    clearTimeout(entry.timer);
    entry.timer = undefined;
    void exited.then(() => {
      decide(entry, 'unconfirmed');
      prune();
    });
  }

  /**
   * After a successful reply, its report decides whether the mode applied. With none within the grace it is unconfirmed (a late report
   * still counts). A restore during close waits past close's deadline for Claude's report or Claude Code's observed end.
   */
  function awaitReport(entry: Write): void {
    entry.awaiting = true;
    const exited = entry.kind === 'restore' && input.closing() ? input.exited?.() : undefined;
    if (exited) return awaitExit(entry, exited);
    const graceMs = input.graceMs();
    entry.timer = setTimeout(() => {
      decide(entry, 'unconfirmed');
      prune();
    }, graceMs);
  }

  /**
   * After Claude showed its mode: a write answered success whose report is still awaited, with every earlier one decided and no report of
   * theirs to come, changed nothing when it names the mode Claude shows: applied.
   */
  function noops(): void {
    for (const entry of writes) {
      if (!entry.settled) return;
      if (!moving(entry)) continue;
      if (entry.decided || entry.target !== observed) return;
      entry.awaiting = false;
      decide(entry, 'accepted');
    }
  }

  /** Claude applies writes in the order it read them: each answer is taken once every earlier write's has been. */
  function settle(): void {
    for (const [index, entry] of writes.entries()) {
      if (entry.settled) continue;
      if (!entry.answer) break;
      entry.settled = true;
      if (entry.answer === 'unanswered') decide(entry, 'unconfirmed');
      else if (entry.answer === 'refused') {
        if (entry.reported) native(entry.target);
        decide(entry, 'refused');
      } else if (entry.reported) decide(entry, 'accepted');
      else if (entry.silent) decide(entry, entry.noop ? 'accepted' : 'unapplied');
      // Claude's mode before it is the one Claude showed once no earlier write's report is still to come: naming it, it changed nothing.
      else if (observed === entry.target && !writes.slice(0, index).some(moving)) decide(entry, 'accepted');
      else awaitReport(entry);
    }
    prune();
  }

  /** Decided in the step that hands it to Claude, so nothing (close, a turn's stop) begins between the decision and the write. */
  function send(target: string, kind: Write['kind'], accepted: (order: number) => void = () => undefined,
    owners?: readonly [ClaudeCodeWriteOwner, ...ClaudeCodeWriteOwner[]]): Promise<ClaudeCodeModeAnswer> {
    if (!input.writable() || (kind !== 'restore' && input.closing())) return Promise.resolve('closed');
    const order = (sent += 1);
    return new Promise<ClaudeCodeModeAnswer>((done) => {
      let reported = false;
      const claimReport = () => {
        if (reported) return false;
        reported = true;
        return true;
      };
      const entry: Write = { target, kind, claimReport, settled: false, reported: false, silent: false, noop: false, shown: shownNow(), awaiting: false,
        decided: false, accepted: () => accepted(order), done };
      writes.push(entry);
      let written: Promise<unknown>;
      try {
        written = Promise.resolve(input.write(target, kind, owners, claimReport));
      } catch (error) {
        written = Promise.reject(error);
      }
      void written.then((): Write['answer'] => 'accepted',
        (error: unknown): Write['answer'] => refusedByClaude(error) ? 'refused' : 'unanswered').then((answer) => {
        entry.answer = answer;
        settle();
      });
    });
  }

  async function restore(turn: object, owner?: ClaudeCodeWriteOwner): Promise<ClaudeCodeModeRestore> {
    await until(() => !choosing());
    if (restoring !== turn) return 'unchanged';
    restoring = undefined;
    if (override === turn) override = undefined;
    const target = intent!;
    const away = observed !== target || writes.some((entry) => moving(entry) && entry.target !== target);
    if (!away) return 'unchanged';
    // A mode the provider does not read that is not the intent: one of its own writes may still explain it, so nothing is written over it.
    if (observed !== undefined && !input.readable(observed)) return 'unowned';
    const answer = await send(target, 'restore', undefined, owner ? [owner] : undefined);
    // Needed but not sent (the session can no longer write): Claude may still hold another mode, which is never `unchanged`.
    return answer === 'accepted' ? 'restored' : answer === 'refused' ? 'refused' : answer === 'closed' ? 'unsent' : 'unanswered';
  }

  function release(turn: object, owner?: ClaudeCodeWriteOwner): Promise<ClaudeCodeModeRestore> {
    // Released before its setter went out: nothing was sent for it, so nothing is to be undone.
    if (asking.delete(turn)) {
      wake();
      return Promise.resolve('unchanged');
    }
    if (!planned.delete(turn)) return Promise.resolve('unchanged');
    restoring = turn;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // At the grace's end the restore is revoked: still waiting on a selection, it never sends later, into a turn that is not its own.
    const grace = new Promise<'unanswered' | 'unsent'>((resolve) => {
      timer = setTimeout(() => {
        const unsent = restoring === turn;
        if (unsent) restoring = undefined;
        resolve(unsent ? 'unsent' : 'unanswered');
      }, input.graceMs());
    });
    const decided: Promise<ClaudeCodeModeRestore> = Promise.race([restore(turn, owner), grace]).finally(() => {
      clearTimeout(timer);
      releasing.delete(decided);
    });
    releasing.add(decided);
    return decided;
  }

  /** The member's choice, theirs once Claude applied it: the intent, unless a later choice already is, and the end of an older override. */
  const choose = (target: string) => (order: number) => {
    if (order > chosen) {
      chosen = order;
      intent = target;
    }
    if (order > overriding) override = undefined;
  };

  return Object.freeze({
    /** Claude's mode as the session opened: the value found, kept as Claude named it even when the provider does not read it. */
    start(mode: string | undefined): void {
      observed = mode;
      intent = mode;
      if (mode !== undefined && !input.readable(mode)) input.unreadable();
    },
    /** The member selects `mode` (a `--help` choice): theirs once Claude showed it applied, ending a plan turn's override. */
    select(mode: string, owner?: ClaudeCodeWriteOwner): Promise<ClaudeCodeModeAnswer> {
      const target = claudeCodeAppliedMode(mode);
      return send(target, 'select', choose(target), owner ? [owner] : undefined);
    },
    /**
     * A plan turn enters plan mode; it holds the override once Claude showed plan mode applied. The selections before it decide the mode it
     * returns to, so its setter waits for those Claude answered to show their outcome, and goes out in the step that checks the turn is
     * still `live` and still asking.
     */
    plan(turn: object, live: () => boolean = () => true, owner?: ClaudeCodeWriteOwner): Promise<ClaudeCodePlanAnswer> {
      if (input.closing()) return Promise.resolve('closed');
      asking.add(turn);
      const enter = (): Promise<ClaudeCodePlanAnswer> => {
        if (!asking.delete(turn) || !live() || input.closing()) return Promise.resolve('closed');
        if (intent === undefined) return Promise.resolve('unfound');
        if (!input.restorable(intent)) return Promise.resolve('unrestorable');
        planned.add(turn);
        // An earlier plan turn's restore not yet decided gives way: this turn restores the same intent at its end.
        restoring = undefined;
        if (observed === 'plan' && !writes.some(moving)) {
          overriding = sent;
          override = turn;
          return Promise.resolve('accepted');
        }
        return send('plan', 'plan', (order) => {
          // Shown applied after the turn was released: it holds nothing, and its end's restore follows it.
          if (!planned.has(turn)) return;
          overriding = order;
          override = turn;
        }, owner ? [owner] : undefined);
      };
      if (!confirming()) return enter();
      return until(() => !confirming() || !asking.has(turn) || input.closing()).then(enter);
    },
    /** A turn ended, was canceled or closed: a plan turn writes the intent back (see the rules above). */
    release,
    /** A plan turn Claude never settled at close: nothing is written back into a turn that may still run, and Claude Code is ended next. */
    abandon(turn: object): void {
      asking.delete(turn);
      planned.delete(turn);
      if (restoring === turn) restoring = undefined;
      if (override === turn) override = undefined;
    },
    /**
     * Close: every plan turn still held is released; resolves with their outcomes once every release in progress is decided and, with
     * `answers` (a session someone holds), every write sent shows its outcome, within the grace. One that has not by then is `unconfirmed`.
     */
    async close(answers = true): Promise<readonly ClaudeCodeModeRestore[]> {
      // As close begins, a restore already waiting on a timer from before it is taken over: Claude's report or Claude Code's end decides it.
      const exited = input.exited?.();
      if (exited) for (const entry of writes) if (entry.kind === 'restore' && entry.awaiting && !entry.decided) awaitExit(entry, exited);
      asking.clear();
      wake();
      const held = [...planned].map((turn) => release(turn));
      let timer: ReturnType<typeof setTimeout> | undefined;
      const shown = !answers ? undefined
        : Promise.race([until(() => !deciding()), new Promise<void>((resolve) => { timer = setTimeout(resolve, input.graceMs()); })]);
      await Promise.all([...releasing]);
      const outcomes = await Promise.all(held);
      await shown;
      clearTimeout(timer);
      // A restore already sent is never cut off at the deadline: its receipt stays open, and its outcome is reported when it settles.
      for (const entry of writes) if (entry.kind !== 'restore') decide(entry, 'unconfirmed');
      ended = true;
      return outcomes;
    },
    /** Settles once every restore's receipt has settled: by Claude's report or answer, or Claude Code's observed end. */
    receipts: (): Promise<void> => until(() => writes.every((entry) => entry.kind !== 'restore' || entry.decided)),
    /** Close's part here ended: each restore decided from now on is reported as settled after close. */
    get closed() { return ended; },
    /** Claude reported its mode changed (a `status` frame): a write's own report, or a change it made itself. */
    reported(mode: string): void {
      seen += 1;
      const index = writes.findIndex((entry) => moving(entry) && entry.target === mode);
      if (index < 0) {
        native(mode);
        prune();
        return;
      }
      // Every write before it changed nothing; one naming a mode Claude showed while it was unanswered was applied, as a no-op.
      for (const earlier of writes.slice(0, index)) {
        if (!moving(earlier)) continue;
        earlier.silent = true;
        earlier.awaiting = false;
        earlier.noop = earlier.shown.has(earlier.target);
        if (earlier.settled) decide(earlier, earlier.noop ? 'accepted' : 'unapplied');
      }
      const entry = writes[index]!;
      entry.reported = true;
      entry.reportedAt = seen;
      entry.awaiting = false;
      show(mode);
      if (entry.settled && !entry.decided) decide(entry, 'accepted');
      // Shown applied after its grace: its caller was told it is unconfirmed, and the mode it set is Claude's all the same.
      else if (entry.outcome === 'unconfirmed') entry.accepted();
      noops();
      prune();
    },
    /**
     * The member answered one of Claude's own dialogs with a mode (ExitPlanMode's choice, a remembered suggestion's `setMode`): the reply
     * travels through Claude's callback, never as a setter, and is accounted as a selection Claude applies once it reports that mode.
     */
    delivered(mode: string): void {
      const target = claudeCodeAppliedMode(mode);
      const order = (sent += 1);
      const entry: Write = { target, kind: 'select', answer: 'accepted', settled: true, reported: false, silent: false, noop: false,
        shown: shownNow(), awaiting: false, decided: false, done: () => undefined, accepted: () => choose(target)(order) };
      // The mode Claude shows, with no earlier write's report still to come: Claude changes nothing, and reports nothing.
      const already = observed === target && !writes.some(moving);
      writes.push(entry);
      if (already) decide(entry, 'accepted');
      else awaitReport(entry);
      prune();
    },
    /**
     * Whether a plan turn's prompt may go out in plan mode: plan is Claude's mode as Claude itself last showed it, and either the turn
     * holds the override or the member chose plan themselves. A later choice of another mode, or Claude's own change, ends it.
     */
    holds: (turn: object) => observed === 'plan' && (override === turn || intent === 'plan'),
    /** Resolves once `turn` may send its prompt in plan mode (see `holds`), or no longer can (no write left to decide, or close began). */
    async confirmed(turn: object): Promise<boolean> {
      const holds = () => observed === 'plan' && (override === turn || intent === 'plan');
      await until(() => holds() || (override !== turn && intent !== 'plan' && !deciding()) || input.closing());
      return holds();
    },
    /**
     * Claude named its mode in an init frame, after every report before it: taken once Claude has answered every write, a write still
     * awaiting its report changed nothing (applied only if it names that mode). With no plan turn holding or restoring, a difference from
     * the intent the provider's own writes explain (one was still awaiting) has the intent written back; any other is Claude's own.
     */
    snapshot(mode: string): void {
      const before = observed;
      show(mode);
      if (unanswered()) {
        prune();
        return;
      }
      const explained = writes.length > 0;
      for (const entry of writes) {
        if (!entry.awaiting) continue;
        entry.awaiting = false;
        // Shown applied after its grace: its caller was told it is unconfirmed, and the mode it set is Claude's all the same.
        if (entry.target === mode && entry.outcome === 'unconfirmed') entry.accepted();
        decide(entry, entry.target === mode ? 'accepted' : 'unapplied');
      }
      prune();
      if (override !== undefined || restoring !== undefined) return;
      if (!explained) {
        if (before !== mode) native(mode);
        return;
      }
      if (!input.readable(mode)) return native(mode);
      if (intent !== undefined && intent !== mode) void send(intent, 'reapply');
    },
  });
}
