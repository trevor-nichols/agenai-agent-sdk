// ------------------------------------------------------------------------------------------------
//                receipt.ts - Portable native control receipts and one launch's observer
// ------------------------------------------------------------------------------------------------

import type { AgentJsonValue } from '@agen-ai/agent-protocol';

import type { ControlReason, ControlRuntime } from './types.js';
import { observeReceipt, replayReceipt } from './receiptReplay.js';

export interface ControlFieldSpec {
  readonly scope: 'session' | 'turn' | 'run' | 'request';
  readonly earliest: 'before_input' | 'during_run' | 'unavailable';
  readonly destinations: readonly string[];
  readonly sources: readonly string[];
  /** Accept only the provider's safe, closed value shape, including nested keys and identifiers. */
  readonly accepts: (value: unknown) => boolean;
  /** Defaults to exact structural equality. Only use for documented native equivalents. */
  readonly matches?: (selected: unknown, observed: unknown) => boolean;
}

export interface ControlReceiptSpec<P extends string = string, F extends string = string> {
  readonly provider: P;
  /** Omitted for the original field inventory. New inventories start at 2. */
  readonly schemaRevision?: number;
  readonly fields: Readonly<Record<F, ControlFieldSpec>>;
  /** Pure provider-specific checks, for example mandatory IDs, legal sources and combinations. */
  readonly validate?: (receipt: ControlReceipt<P, F>) => boolean;
}

type Ids = Readonly<{ sessionId?: string; turnId?: string; runId?: string; requestId?: string }>;
type Terminal = 'completed' | 'failed' | 'canceled' | 'expired';
type Cleanup = 'owed' | 'confirmed';

type Proposal<F extends string> = Readonly<{
  proposalRevision: string;
  launchId: string;
  runtime: ControlRuntime;
  selection: Readonly<Partial<Record<F, unknown>>>;
  requireBeforeInput?: readonly F[];
}> | Readonly<{ refusal: ControlReason }>;

type Field<F extends string> = Readonly<{
  field: F;
  scope: ControlFieldSpec['scope'];
  earliest: ControlFieldSpec['earliest'];
  required: boolean;
  /** Absence denotes inheritance. A present null is a reset only if the field admits it. */
  selected?: AgentJsonValue;
  outcome: 'matched' | 'mismatch' | 'unavailable' | 'rejected';
  reason: 'confirmed' | 'conflict' | 'missing' | 'inherited' | 'refused' | 'overflow';
}>;

type Observation<F extends string> = Readonly<{
  timing: 'before_input' | 'during_run' | 'after_terminal' | 'cleanup';
} & (
  | { kind: 'sent'; field: F; destination: string; value?: AgentJsonValue }
  | { kind: 'reported' | 'used'; field: F; source: string; value: AgentJsonValue }
  | { kind: 'conflict'; field: F; source: string }
  | { kind: 'bind'; ids: Ids }
  | { kind: 'refuse' | 'invalidate'; reason: ControlReason }
  | { kind: 'dispatch' | 'uncertain' | 'cancel' | 'retry' | 'overflow' }
  | { kind: 'reroute'; from: string; to: string }
  | { kind: 'child'; id: string }
  | { kind: 'settle'; outcome: Terminal }
  | { kind: 'cleanup'; status: Cleanup }
)>;

export interface ControlReceipt<P extends string = string, F extends string = string> {
  readonly version: 1;
  readonly provider: P;
  /** Provider field format. Independent of the envelope version and the observation counter. */
  readonly schemaRevision?: number;
  readonly revision: number;
  readonly proposalRevision?: string;
  readonly launchId?: string;
  readonly runtime?: ControlRuntime;
  readonly ids: Ids;
  readonly send: 'prepared' | 'refused' | 'dispatched' | 'uncertain' | 'settled';
  readonly terminal?: Terminal;
  readonly refusal?: ControlReason;
  readonly invalidation?: ControlReason;
  readonly canceled: boolean;
  readonly cleanup: 'pending' | Cleanup;
  readonly overflow: boolean;
  readonly fields: readonly Field<F>[];
  /** Ordered facts about the original operation. A child ID never becomes a primary ID. */
  readonly observations: readonly Observation<F>[];
}

export interface ControlReceiptObserver<P extends string = string, F extends string = string> {
  readonly receipt: () => ControlReceipt<P, F>;
  readonly bind: (ids: Ids) => void;
  readonly sent: (field: F, destination: string, value?: unknown) => void;
  readonly reported: (field: F, source: string, value: unknown) => void;
  /** Preserve a contradicted expectation when the native value is private or malformed. */
  readonly conflict: (field: F, source: string) => void;
  readonly used: (field: F, source: string, value: unknown) => void;
  readonly refuse: (reason: ControlReason) => void;
  readonly invalidate: (reason: ControlReason) => void;
  /** Publish the primary frame's sent values only when the entire dispatch is admitted. */
  readonly dispatch: (sent?: readonly Readonly<{ field: F; destination: string; value: unknown }>[]) => void;
  readonly uncertain: () => void;
  readonly cancel: () => void;
  readonly retry: () => void;
  readonly reroute: (from: string, to: string) => void;
  readonly child: (id: string) => void;
  readonly settle: (outcome: Terminal) => void;
  readonly cleanup: (status: Cleanup) => void;
}

/** Capture facts from existing native observers. Never pass raw events, credentials or caller text. */
export function createControlReceipt<P extends string, F extends string>(
  schema: ControlReceiptSpec<P, F>, proposal: Proposal<NoInfer<F>>,
): ControlReceiptObserver<P, F> {
  return observeReceipt(schema, proposal);
}

/**
 * Verify internal consistency only. Authenticate the journal and compare approved IDs separately.
 * A previous inventory is for offline reads only. Select by revision before processing observations.
 */
export function parseControlReceipt<P extends string, F extends string, Previous extends F = F>(
  schema: ControlReceiptSpec<P, F>, value: unknown,
  previous?: ControlReceiptSpec<NoInfer<P>, Previous>,
): ControlReceipt<P, F> {
  return replayReceipt(schema, value, previous);
}
