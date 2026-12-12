// ------------------------------------------------------------------------------------------------
//                modeWorldSteps.ts - The steps, standing and findings of the mode controller's world (checklist 7)
// ------------------------------------------------------------------------------------------------
// support/modeWorld.ts runs these against the controller over a fake Claude Code; tests/modeController.test.ts
// enumerates them and holds each finished run to item 7.

import type { ClaudeCodeModeRestore } from '../../src/node/session/modes.js';

export const GRACE_MS = 1_000;
export type Policy = 'before' | 'after' | 'late';
export const POLICIES: readonly Policy[] = ['before', 'after', 'late'];

/** 2.1.328's modes (`rH`), the world's own copy: the provider reads a mode one of Claude's `--help` choices applies. */
export const CLAUDE_CODE_MODES: ReadonlySet<string> = new Set(['acceptEdits', 'auto', 'bypassPermissions', 'default', 'dontAsk', 'plan']);

export type WorldStep = Readonly<
  | { do: 'select'; choice: string }
  /** A plan turn begins without writing (its prompt is being composed); a stop or close now leaves its plan change unsent. */
  | { do: 'enter' }
  /**
   * A plan turn's setter (a turn entering, else a new one); its prompt is written once Claude accepts plan, and Claude's init frame
   * follows. `stopAfter`: the turn is stopped that many microtasks after asking for its setter, before anything else happens.
   */
  | { do: 'plan'; stopAfter?: number }
  /**
   * Claude reads and answers the next write it can; a held `auto` before it is overtaken first. `later`: Claude answers and reports it
   * now, and its acknowledgement reaches the controller only at the next `ack` (the SDK's order, not Claude's).
   */
  | { do: 'answer'; accept: boolean; later?: boolean }
  /** The acknowledgement held back by `later` reaches the controller. */
  | { do: 'ack' }
  /** Claude's pending model switch completes: a held `auto` is applied. */
  | { do: 'switched' }
  /** Claude changes its own mode during the running turn, with nothing else in flight (or between a report and its acknowledgement). */
  | { do: 'native'; mode: string }
  /** The member chooses `mode` in Claude's own dialog (ExitPlanMode's choice, a remembered suggestion's `setMode`); Claude applies it. */
  | { do: 'dialog'; mode: string }
  /** The configuration read a plan turn's prompt waits on finishes: the prompt goes out only while the turn still holds plan mode. */
  | { do: 'prompt' }
  /** The plan turn ends: its end once its prompt was written, a cancel before; `interrupt` (an abort) either way. */
  | { do: 'release'; kind: 'settle' | 'interrupt' }
  /** A turn without plan mode begins: Claude's init frame names its mode. */
  | { do: 'turn' }
  /**
   * The session closes: a plan turn running after its prompt is interrupted first, and Claude settles it or not. `queued`: a member's
   * selection asked `ticks` microtasks before close begins, nothing settling in between.
   */
  | { do: 'close'; settles: boolean; queued?: string; ticks?: number }
  | { do: 'grace' }>;

export interface Standing {
  readonly answerable: boolean;
  readonly held: boolean;
  /** A plan turn has begun and is not released; `entering` before its setter, `dispatched` once its prompt is written. */
  readonly running: boolean;
  readonly entering: boolean;
  readonly dispatched: boolean;
  readonly quiescent: boolean;
  readonly closing: boolean;
  /** An acknowledgement is held back (`answer` with `later`). */
  readonly acking: boolean;
  /** A plan turn Claude showed in plan mode waits on its configuration read before its prompt. */
  readonly waiting: boolean;
}

export interface WorldResult {
  readonly writes: readonly string[];
  /** Each release's outcome, in release order (`pending` while undecided), and what it must be from Claude's answers and the graces alone. */
  readonly outcomes: readonly (ClaudeCodeModeRestore | 'pending')[];
  readonly expected: readonly (ClaudeCodeModeRestore | 'pending')[];
  /** Claude's mode as the controller last reported it, and Claude's own. */
  readonly known: string;
  readonly mode: string;
  /** The member's intent: the mode found, each selection Claude applied, each change Claude made itself. */
  readonly intent: string;
  readonly standing: Standing;
  /**
   * Wrong writes: after close finished; a restore naming a mode other than the member's intent (so never a selection that was not
   * sent or not applied); a restore after a plan turn was stopped or closed before its first write; any write but close's own restore
   * once close began; a plan setter sent after its turn was stopped; a prompt written outside plan.
   */
  readonly afterClose: number;
  readonly strayRestores: number;
  readonly unsentRestores: number;
  readonly closingWrites: number;
  readonly lateSetters: number;
  readonly promptsOutsidePlan: number;
  /** Plan turns whose prompt was refused while Claude showed plan mode and nothing had taken it from them. */
  readonly promptsRefused: number;
  /** Plan turns started over a mode the provider cannot write back, or refused over one it can. */
  readonly wrongPlans: number;
  /**
   * Each selection whose reported outcome is not what Claude's frames showed of what it did: applied, refused, overtaken, unconfirmed
   * (nothing shown within the grace), or never sent.
   */
  readonly selections: readonly string[];
  /** A selection Claude applied without changing its mode and the grace ended before anything showed it: the intent cannot be known. */
  readonly unknowable: boolean;
  /** A plan turn close ended without Claude settling it. */
  readonly abandoned: boolean;
}
