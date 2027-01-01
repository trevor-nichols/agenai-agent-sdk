// ------------------------------------------------------------------------------------------------
//                types.ts - One-use native settings and consumer-owned consent - Agent Protocol
// ------------------------------------------------------------------------------------------------

import type {
  AgentConfigurationValue, AgentInstanceId, AgentSessionConfiguration, AgentSessionId, AgentStructuredOutputRequest, AgentTurnInteractionMode,
} from '@agen-ai/agent-protocol';
import type { AgentProviderDriver } from '@agen-ai/agent-runtime';
import type { ControlReceipt } from './receipt.js';

export type ControlScope = Readonly<{
  instanceId: AgentInstanceId;
  sessionId: AgentSessionId;
  workingDirectory: string;
}>;

declare const approval: unique symbol;
/** An in-memory identity. A serialized or copied object has no authority. */
export type ControlApproval<P extends string> = Readonly<{ [approval]: P }>;

export type ControlOptions<P extends string> = Readonly<{
  version: 1;
  /** A nonsecret revision. Rotate it whenever the approved account, sources or policy change. */
  readAuthority: (instanceId: AgentInstanceId) => string | null;
  /** Return the original handle only for this scope and while consent remains valid. */
  readApproval: (scope: ControlScope) => ControlApproval<P> | null;
}>;

export const CONTROL_REASON_CODES = [
  'unsupported', 'denied', 'unknown', 'incomplete', 'ambiguous', 'stale', 'expired',
  'reused', 'invalid', 'canceled', 'unavailable', 'mismatch', 'uncertain',
] as const;
export type ControlReasonCode = (typeof CONTROL_REASON_CODES)[number];
export type ControlPhase = 'discover' | 'prepare' | 'open' | 'send' | 'observe' | 'cleanup';
export type ControlReason<F extends string = string> = Readonly<{
  code: ControlReasonCode;
  phase: ControlPhase;
  field?: F;
  action: 'rediscover' | 'change_selection' | 'stop';
}>;

export function controlReason<F extends string>(code: ControlReasonCode, phase: ControlPhase, field?: F): ControlReason<F> {
  const action = code === 'expired' || code === 'stale' || code === 'reused' ? 'rediscover'
    : code === 'unsupported' || code === 'invalid' || code === 'ambiguous' ? 'change_selection' : 'stop';
  return Object.freeze({ code, phase, action, ...(field === undefined ? {} : { field }) });
}

/** Carries only bounded vocabulary. Never copy an exception's message into a receipt. */
export class ControlError extends Error {
  readonly reason: ControlReason;
  constructor(code: ControlReasonCode, phase: ControlPhase, field?: string) {
    super(`Native control ${phase} failed (${code}).`);
    this.name = 'ControlError';
    this.reason = controlReason(code, phase, field);
  }
}

export type ControlDiscoveryInput = Readonly<{
  instanceId: AgentInstanceId;
  workingDirectory: string;
  signal?: AbortSignal;
}>;
export type ControlDiscovery<M> = Readonly<{ kind: 'available'; revision: string; menu: M }>;
export type ControlUnavailable<F extends string> = Readonly<{ kind: 'unavailable'; reason: ControlReason<F> }>;
export type ControlPreparation<M, S, F extends string> = Readonly<{
  discovery: ControlDiscovery<M>;
  sessionId: AgentSessionId;
  selection: S;
  /** Explicitly request native structured output for this launch's only Task. */
  output?: AgentStructuredOutputRequest;
  requireBeforeInput?: readonly F[];
  expiresAtMs: number;
}>;

export type ControlRuntime = Readonly<{
  version: string;
  route: string;
  executableVersion?: string;
  platform?: string;
}>;

export type ControlProposal<P extends string, S, F extends string> = Readonly<{
  version: 1;
  provider: P;
  revision: string;
  discoveryRevision: string;
  scope: ControlScope;
  runtime: ControlRuntime;
  selection: S;
  /** The private request is available on the live launch only. */
  structuredOutput?: 'session' | 'turn';
  requireBeforeInput: readonly F[];
  expiresAtMs: number;
}>;

export type ControlLaunch<P extends string, S, F extends string> = Readonly<{
  proposal: ControlProposal<P, S, F>;
  approval: ControlApproval<P>;
  configuration: Readonly<Record<string, AgentConfigurationValue>>;
  sessionConfiguration: AgentSessionConfiguration;
  interactionMode: AgentTurnInteractionMode;
  /** Review before approving and supply at the declared scope. Never persist the schema. */
  readOutput?: () => AgentStructuredOutputRequest;
  receipt: () => ControlReceipt<P, F>;
  revoke: () => void;
}>;

export type ControlResult<P extends string, S, F extends string> =
  | Readonly<{ kind: 'ready'; launch: ControlLaunch<P, S, F> }>
  | Readonly<{ kind: 'rejected'; reason: ControlReason<F>; receipt: ControlReceipt<P, F> }>;

export interface ControlledProvider<P extends string, M, S, F extends string> {
  readonly driver: AgentProviderDriver;
  readonly discover: (input: ControlDiscoveryInput) => Promise<ControlDiscovery<M> | ControlUnavailable<F>>;
  readonly prepare: (input: ControlPreparation<M, S, F>) => ControlResult<P, S, F>;
}
