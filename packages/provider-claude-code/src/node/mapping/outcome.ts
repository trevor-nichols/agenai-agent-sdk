// ------------------------------------------------------------------------------------------------
//                outcome.ts - Every item's outcome from all of its native evidence (checklist 4, 10)
// ------------------------------------------------------------------------------------------------
// Success needs Claude's own report that the item ended, with every flag it carries known and none
// saying failure, and no permission denial. A missing report or a value the provider does not
// recognize is never success: the item stays open while the turn runs, and the turn's end settles it
// as canceled (a canceled turn) or failed.

export type ClaudeCodeItemStatus = 'completed' | 'failed' | 'canceled';

export interface ClaudeCodeItemEvidence {
  /** Claude reported the item's end (a tool_result, a hook response, a task notification). */
  readonly reported: boolean;
  /** The report's error flag as Claude sent it (`is_error`); absent means Claude set none. */
  readonly error?: unknown;
  /** The report's interruption flag as Claude sent it; absent means Claude set none. */
  readonly interrupted?: unknown;
  /** Claude's result lists the item's tool use among its permission denials. */
  readonly denied?: boolean;
  /** The turn's end, once the item is settled at teardown; undefined while the turn runs. */
  readonly ending?: ClaudeCodeItemStatus;
}

const unset = (flag: unknown) => flag === undefined || flag === false;

/** The item's status, or undefined while it must stay open; once the turn has ended, always a status. */
export function claudeCodeItemOutcome(evidence: ClaudeCodeItemEvidence & { readonly ending: ClaudeCodeItemStatus }): ClaudeCodeItemStatus;
export function claudeCodeItemOutcome(evidence: ClaudeCodeItemEvidence): ClaudeCodeItemStatus | undefined;
export function claudeCodeItemOutcome(evidence: ClaudeCodeItemEvidence): ClaudeCodeItemStatus | undefined {
  if (evidence.reported && evidence.interrupted === true) return 'canceled';
  if (evidence.denied === true || (evidence.reported && evidence.error === true)) return 'failed';
  if (evidence.reported && unset(evidence.error) && unset(evidence.interrupted)) return 'completed';
  if (evidence.ending === undefined) return undefined;
  return evidence.ending === 'canceled' ? 'canceled' : 'failed';
}

/** Hook and task outcomes as evidence: Claude's documented values, and anything else as unrecognized. */
export function claudeCodeReportedOutcome(value: unknown, values: Readonly<{ success: readonly string[]; failure: readonly string[];
  canceled: readonly string[] }>): ClaudeCodeItemEvidence {
  const text = typeof value === 'string' ? value : undefined;
  if (text !== undefined && values.success.includes(text)) return { reported: true };
  if (text !== undefined && values.failure.includes(text)) return { reported: true, error: true };
  if (text !== undefined && values.canceled.includes(text)) return { reported: true, interrupted: true };
  return { reported: true, error: value ?? null };
}
