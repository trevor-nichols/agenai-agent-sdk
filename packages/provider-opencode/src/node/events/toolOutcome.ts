// ------------------------------------------------------------------------------------------------
//                toolOutcome.ts - One OpenCode tool call's outcome from all of its native evidence
// ------------------------------------------------------------------------------------------------

import type { OpenCodeNative } from '../raw.js';
import type { OpenCodeToolKind } from './toolKinds.js';
import type { OpenCodeEvent } from './stream.js';
import { nativeRecord, type OpenCodeToolEnd } from './types.js';
import { OPENCODE_SHELL_STATUS, OPENCODE_TOOL_FAILURE, OPENCODE_TOOL_RESULT_STATUS } from '../tolerance.js';

/** How a turn or operation ended when it closed an item OpenCode had not ended. */
export type OpenCodeClosure = 'completed' | 'failed' | 'canceled';

/** A call's outcome; `open` while its evidence settles nothing, so later evidence or its closure does. */
export type OpenCodeToolOutcome = 'completed' | 'failed' | 'canceled' | 'open';

/** The tools whose result metadata OpenCode 2.2.5 documents fields of the call's own outcome for. */
export type OpenCodeToolFamily = 'shell' | 'subagent' | 'other';

/** A call's family, from its kind as first published, never from the catalog OpenCode reports now. */
export function openCodeToolFamily(kind: OpenCodeToolKind): OpenCodeToolFamily {
  return kind === 'command_execution' ? 'shell' : kind === 'collaboration_tool_call' ? 'subagent' : 'other';
}

export function openCodeToolEnd(event: OpenCodeEvent): OpenCodeToolEnd | undefined {
  if (event.type !== 'session.tool.success' && event.type !== 'session.tool.failed') return undefined;
  const metadata = nativeRecord(event.data.metadata);
  return { end: event.type === 'session.tool.success' ? 'success' : 'failure', ...(metadata ? { toolMetadata: metadata } : {}), content: event.data.content,
    ...(event.type === 'session.tool.failed' ? { errorType: nativeRecord(event.data.error)?.type } : {}) };
}

export interface OpenCodeToolEvidence {
  /** OpenCode's own end of the call: `session.tool.success` or `session.tool.failed`; absent until it reports one. */
  readonly end?: 'success' | 'failure';
  /** The failure's `error.type`. */
  readonly errorType?: unknown;
  /** The result's `metadata`. */
  readonly toolMetadata?: Readonly<Record<string, OpenCodeNative | undefined>>;
  /** OpenCode's success includes its result parts, even when the list is empty. */
  readonly content?: unknown;
  readonly family: OpenCodeToolFamily;
  /**
   * The shell OpenCode ran the call in, present once OpenCode linked the call to one (`shellID`); its state is
   * independent of delivery of the tool's result to the model. A call with a shell is read as a shell, whatever its name.
   */
  readonly shell?: Readonly<{ status?: unknown; exit?: unknown; signal?: unknown }>;
  /** OpenCode took a reject the provider sent for a permission it asked for this call. */
  readonly rejected?: boolean;
  /** The turn or operation ended before this evidence settled the call. */
  readonly closedBy?: OpenCodeClosure;
}

/** Every item closed without its native end: canceled only by an interrupt, otherwise failed; never a success. */
export function openCodeClosedStatus(closedBy: OpenCodeClosure): 'failed' | 'canceled' {
  return closedBy === 'canceled' ? 'canceled' : 'failed';
}

type Reading = 'neutral' | 'failure' | 'unknown';

function exitReading(value: unknown): Reading {
  if (value === undefined || value === 0) return 'neutral';
  return Number.isSafeInteger(value) ? 'failure' : 'unknown';
}

function shellReadings(metadata: OpenCodeToolEvidence['toolMetadata']): readonly Reading[] {
  const signal = metadata?.signal;
  const timeout = metadata?.timeout;
  return [exitReading(metadata?.exit), signal === undefined ? 'neutral' : typeof signal === 'string' ? 'failure' : 'unknown',
    timeout === undefined || timeout === false ? 'neutral' : timeout === true ? 'failure' : 'unknown'];
}

/** Success needs OpenCode's own result. A background shell's result remains open until the shell exits. */
export function openCodeToolOutcome(evidence: OpenCodeToolEvidence): OpenCodeToolOutcome {
  if (evidence.end === 'failure') return OPENCODE_TOOL_FAILURE.read(evidence.errorType);
  if (evidence.end === undefined && evidence.closedBy === undefined) return 'open';
  const shelled = evidence.family === 'shell' || evidence.shell !== undefined;
  const shell = shelled ? evidence.shell : undefined;
  const shellStatus = OPENCODE_SHELL_STATUS.read(shell?.status);
  const readings = shelled ? shellReadings(evidence.toolMetadata) : [];
  if (evidence.rejected || readings.includes('failure') || shellStatus === 'failed'
    || (shellStatus === 'exited' && (exitReading(shell?.exit) === 'failure' || typeof shell?.signal === 'string'))) return 'failed';
  const status = evidence.family === 'other' && !shelled ? undefined : evidence.toolMetadata?.status;
  const result = OPENCODE_TOOL_RESULT_STATUS.read(status);
  const shellExited = shellStatus === 'exited' && shell?.exit === 0;
  const unsettled = readings.includes('unknown') || (status !== undefined && result === 'unknown')
    || (shell?.status !== undefined && shellStatus === 'unknown') || (shellStatus === 'exited' && !shellExited)
    || (shelled && !shellExited && (result === 'background' || shellStatus === 'running'));
  if (evidence.end === 'success' && Array.isArray(evidence.content) && !unsettled) return 'completed';
  if (evidence.closedBy === undefined) return 'open';
  return evidence.end === undefined ? openCodeClosedStatus(evidence.closedBy) : 'failed';
}
