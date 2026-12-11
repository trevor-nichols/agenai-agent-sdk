// ------------------------------------------------------------------------------------------------
//                modeWorldEvidence.ts - What Claude Code's frames let anyone know about each mode write (checklist 7)
// ------------------------------------------------------------------------------------------------
// The SDK's setter returns nothing of Claude's reply, so what a write did is known only from Claude's
// own frames, in Claude's order: its report (Claude answers a write that changes its mode, then reports
// it); a later write's report coming first (this one changed nothing); its answer, when it names the
// mode Claude last showed and no earlier write's report is still to come (it changed nothing, applied);
// an init frame once every write is answered (a write still unreported changed nothing); and nothing
// within the grace (unconfirmed). This file follows that evidence as it reaches the controller; what an
// outcome must then be comes from Claude's truth (support/modeWorld.ts), never from the controller.

/** `dialog`: the member chose a mode in Claude's own dialog; the reply travels through Claude's callback, already answered. */
export type Origin = 'member' | 'plan' | 'restore' | 'dialog';
/** How a write's outcome became knowable: from Claude's frames, at the grace with none, or never before close ended it. */
export type Decided = 'evidence' | 'grace';

/** One write Claude read: Claude's truth about it, and what its frames have shown the controller so far. */
export interface Sent {
  readonly target: string; readonly origin: Origin; held: boolean;
  /** Claude's answer (true: success), whether it applied the write (a no-op included) and whether that changed its mode. */
  answer?: boolean; applied?: boolean; changed?: boolean;
  /** The controller has taken its answer; its report, or a later write's first, has reached the controller. */
  answered: boolean; reported: boolean; silent: boolean;
  /** Answered success, its report may still come. */
  awaiting: boolean;
  decided?: Decided;
  /** Overtaken, then a report of its mode came that cannot be told from its own coming late (Claude's own change, or a later write). */
  confused?: boolean;
  readonly resolve: () => void; readonly reject: () => void;
}

/** Follows the evidence for `sent` (every write, in send order) as it reaches the controller, from `launch`, the mode Claude showed first. */
export function createEvidence(sent: readonly Sent[], launch: string) {
  let shown = launch;
  const moving = (entry: Sent) => !entry.reported && !entry.silent && entry.answer !== false && (!entry.answered || entry.awaiting);
  const decide = (entry: Sent, how: Decided) => { entry.decided ??= how; };

  /** After Claude showed its mode: an answered write still awaited, every earlier one known, naming the mode shown, changed nothing. */
  function noops(): void {
    for (const entry of sent) {
      if (!entry.answered) return;
      if (!moving(entry)) continue;
      if (entry.decided || entry.target !== shown) return;
      entry.awaiting = false;
      decide(entry, 'evidence');
    }
  }

  return {
    get shown() { return shown; },
    moving,
    /** The controller took `entry`'s answer (answers come in send order). */
    answered(entry: Sent): void {
      entry.answered = true;
      const index = sent.indexOf(entry);
      if (entry.answer === false || entry.reported || entry.silent) decide(entry, 'evidence');
      else if (entry.target === shown && !sent.slice(0, index).some(moving)) decide(entry, 'evidence');
      else entry.awaiting = true;
    },
    /** A report of `mode` reached the controller; false when no write waits with that mode (a change Claude made itself). */
    reported(mode: string): boolean {
      const index = sent.findIndex((entry) => moving(entry) && entry.target === mode);
      if (index < 0) {
        shown = mode;
        return false;
      }
      for (const earlier of sent.slice(0, index)) {
        if (!moving(earlier)) continue;
        earlier.silent = true;
        earlier.awaiting = false;
        if (earlier.answered) decide(earlier, 'evidence');
      }
      const entry = sent[index]!;
      entry.reported = true;
      entry.awaiting = false;
      shown = mode;
      if (entry.answered) decide(entry, 'evidence');
      noops();
      return true;
    },
    /** An init frame named `mode`: once every write is answered, each still awaited changed nothing. */
    init(mode: string): void {
      shown = mode;
      if (sent.some((entry) => !entry.answered)) return;
      for (const entry of sent) {
        if (!entry.awaiting) continue;
        entry.awaiting = false;
        decide(entry, 'evidence');
      }
    },
    /** The grace ran out: a write still awaited is unconfirmed. */
    grace(): void {
      for (const entry of sent) if (entry.awaiting) decide(entry, 'grace');
    },
  };
}

export type Evidence = ReturnType<typeof createEvidence>;
