// ------------------------------------------------------------------------------------------------
//                types.ts - OpenCode turn mapping context, state and canonical event construction
// ------------------------------------------------------------------------------------------------

import type { Hash } from 'node:crypto';

import { parseAgentItemId, type AgentItemId, type AgentItemSnapshot, type AgentProviderRefs, type AgentSessionId, type AgentTurnId } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

import { createProviderRuntimeEvent, type ProviderRuntimeEventInput } from '@agen-ai/provider-kit';
import { createProviderLocalEventId, createProviderRefs } from '@agen-ai/provider-kit/node';

import type { OpenCodeHeldStream } from '../credentialStream.js';
import type { OpenCodeDisplay } from '../displayText.js';
import { openCodeHoldFitted, openCodeSettleDraft, type OpenCodeDraft } from '../fittedPositions.js';
import type { OpenCodeFittedText } from '../fittedText.js';
import type { OpenCodeNative, OpenCodeRawText } from '../raw.js';
import type { OpenCodeEvent } from './stream.js';
import type { OpenCodeToolClassification } from './toolKinds.js';

// ------------------------------------------------------------------------------------------------
//                Context And State
// ------------------------------------------------------------------------------------------------

export interface OpenCodeTurnContext {
  readonly sessionId: AgentSessionId;
  readonly turnId: AgentTurnId;
  /** The OpenCode session whose events this context maps: the one this provider session is bound to, or a subagent below it. */
  readonly nativeSessionId: string;
  /** Set when `nativeSessionId` is a subagent's: the session this provider session is bound to. */
  readonly boundSessionId?: string;
  /** Distinguishes items across turns and OpenCode processes. */
  readonly materializationRevision: string;
  readonly display: OpenCodeDisplay;
}

/** OpenCode's own end of a tool call: its event's outcome evidence and its result. */
export interface OpenCodeToolEnd {
  readonly end: 'success' | 'failure';
  readonly errorType?: OpenCodeNative;
  readonly toolMetadata?: Readonly<Record<string, OpenCodeNative | undefined>>;
  readonly content?: OpenCodeNative;
}

export interface OpenCodeToolState {
  readonly key: string;
  readonly callId: string;
  readonly messageId: string;
  readonly itemId: AgentItemId;
  /** Its kind and names as its item was first published; later catalogs never change them. */
  readonly classification: OpenCodeToolClassification;
  name: OpenCodeRawText;
  input?: Readonly<Record<string, OpenCodeNative | undefined>>;
  snapshot: OpenCodeDraft<AgentItemSnapshot>;
  terminal: boolean;
  /** OpenCode's end of the call, kept while its evidence settles nothing, for the call's closure. */
  unsettled?: OpenCodeToolEnd;
  /** The shell OpenCode ran the call in (`shellID` in its progress or result), whose directory and exit the item carries. */
  shellId?: string;
  /**
   * Made for a subagent's or unknown tool so its request has a subject. One OpenCode named lives until OpenCode ends that
   * call or its session, so every request for the call shares it; one made for a single request closes with it.
   */
  synthetic?: true;
}

/**
 * One OpenCode text or reasoning part from its first delta to OpenCode's end of it, kept by the provider session: a
 * subagent's part can outlive the parent turn it began in, and then continues in an item of the next turn.
 */
export interface OpenCodeContentStep {
  readonly kind: 'assistant_message' | 'reasoning';
  /** `providerRefs.itemId` of the part's first item, fixed when the part opened; later items carry it with `:continuation`. */
  readonly reference: string;
  /**
   * UTF-16 units of OpenCode's text received for the part: the digest of all but the last few thousand, and those as
   * text, and its first mebibyte as text too. OpenCode's ended text extends them when its prefix matches; they carry it
   * whole when, compared at its native position, it ends among the first or the last.
   */
  received: number;
  readonly head: Hash;
  tail: string;
  opening: string;
  /** The part's text as a credential-guarded stream: its held tail, and what it published, across the part's items. */
  readonly stream: OpenCodeHeldStream;
  /** The first half of a surrogate pair that ended the last delta, which the next one completes. */
  seam: string;
  /** What the part's stream published, kept only for a plan agent's answer, which becomes the turn's plan artifact. */
  plan?: OpenCodeFittedText;
  /** The digest of the text OpenCode ended the part with: the same end repeated adds nothing. */
  final?: string;
}

/**
 * What a subagent left open when a parent turn ended while OpenCode kept running it (it runs subagents in the
 * background), kept by the provider session for the next turn: its parts by `openCodeStepKey`, its tool calls by key.
 */
export interface OpenCodeCarried {
  readonly steps: Map<string, OpenCodeContentStep>;
  readonly tools: Map<string, OpenCodeToolState>;
  /** A subagent's compaction still running, by its session. */
  readonly compactions: Map<string, OpenCodeCompactionState>;
}

export function createOpenCodeCarried(): OpenCodeCarried {
  return { steps: new Map(), tools: new Map(), compactions: new Map() };
}

/** One compaction's item this turn; `reference` is the `providerRefs.itemId` of its first item, which later ones continue. */
export interface OpenCodeCompactionState {
  readonly itemId: AgentItemId;
  readonly trigger: 'manual' | 'automatic' | 'unknown';
  readonly reference: string;
}

/** A part's key across turns: its session, then its message, kind and ordinal. */
export function openCodeStepKey(sessionId: string, part: string): string {
  return `${sessionId}\u0000${part}`;
}

/** One turn's item for a part: the part's first, or a continuation of a part an earlier turn's item began. */
export interface OpenCodeContentState {
  readonly itemId: AgentItemId;
  readonly kind: 'assistant_message' | 'reasoning';
  readonly step: OpenCodeContentStep;
  /** `providerRefs.itemId` of this item: the part's reference, with `:continuation` after its first item. */
  readonly reference: string;
  terminal: boolean;
}

export interface OpenCodeTurnState {
  readonly tools: Map<string, OpenCodeToolState>;
  readonly content: Map<string, OpenCodeContentState>;
  /** The provider session's open parts and carried tool calls, shared by every scope of the turn and by later turns. */
  readonly carried: OpenCodeCarried;
  /** Each subagent session's own state this turn, by its OpenCode session; empty in a subagent's state. */
  readonly subagents: Map<string, OpenCodeTurnState>;
  /** The agent OpenCode ran the session's last step with. */
  agent?: string;
  /** The session's newest final-answer text while OpenCode's plan agent ran it. */
  planText?: OpenCodeFittedText;
  planStepsDigest?: string;
  /** A root execution started while this turn waited for OpenCode to deliver its prompt. */
  executionStarted?: boolean;
  /** The compaction OpenCode started and has not ended; its end omits the `inputID` its start named. */
  compaction?: OpenCodeCompactionState;
  compactions?: number;
  terminal?: 'completed' | 'failed' | 'canceled';
}

/** `carried` is the provider session's; an operation that publishes no items passes none and keeps nothing for a turn. */
export function createOpenCodeTurnState(carried: OpenCodeCarried = createOpenCodeCarried()): OpenCodeTurnState {
  return { tools: new Map(), content: new Map(), carried, subagents: new Map() };
}

interface OpenCodeScope {
  readonly context: OpenCodeTurnContext;
  readonly state: OpenCodeTurnState;
}

/** From the bound session's `context`, the context of outputs another OpenCode session reported: they name that session. */
export function openCodeSessionContext(context: OpenCodeTurnContext, sessionId: string): OpenCodeTurnContext {
  return sessionId === context.nativeSessionId ? context : { ...context, nativeSessionId: sessionId, boundSessionId: context.nativeSessionId };
}

/**
 * The context and state one session's events map with, from the bound session's `mapping`: its own, or a subagent's,
 * whose items carry the subagent's OpenCode session as their conversation and never touch the bound session's state.
 */
export function openCodeSessionScope<T extends OpenCodeScope>(mapping: T, sessionId: string): T {
  if (sessionId === mapping.context.nativeSessionId) return mapping;
  let state = mapping.state.subagents.get(sessionId);
  if (!state) {
    state = { tools: new Map(), content: new Map(), carried: mapping.state.carried, subagents: new Map() };
    mapping.state.subagents.set(sessionId, state);
  }
  return { ...mapping, context: openCodeSessionContext(mapping.context, sessionId), state };
}

/** The bound session's scope, then each subagent's this turn mapped, in the order the turn first saw them. */
export function openCodeSessionScopes<T extends OpenCodeScope>(mapping: T): readonly T[] {
  return [mapping, ...[...mapping.state.subagents.keys()].map((sessionId) => openCodeSessionScope(mapping, sessionId))];
}

// ------------------------------------------------------------------------------------------------
//                Identity And Construction
// ------------------------------------------------------------------------------------------------

export function openCodeLocalId(kind: string, identity: string): string {
  return createProviderLocalEventId('opencode', kind, identity);
}

/** Keyed by the session whose context made it, so a subagent's item never shares an id with the bound session's. */
export function openCodeItemId(context: OpenCodeTurnContext, kind: string, identity: string): AgentItemId {
  return parseAgentItemId(openCodeLocalId(kind, [context.materializationRevision, context.turnId, context.nativeSessionId, identity].join('\u0000')));
}

export function openCodeProviderRefs(context: OpenCodeTurnContext, itemId?: string, requestId?: string): AgentProviderRefs {
  const refs = createProviderRefs({
    conversationId: context.nativeSessionId,
    turnId: context.turnId,
    ...(itemId ? { itemId } : {}),
    ...(requestId ? { requestId } : {}),
  });
  if (!refs) throw new TypeError('OpenCode provider references are empty.');
  return refs;
}

/** An event as the provider builds it: fitted text where its published strings will be, recorded by position once built. */
export function openCodeOutput(
  context: OpenCodeTurnContext,
  occurredAt: string,
  event: OpenCodeDraft<ProviderRuntimeEventInput>,
  native?: OpenCodeEvent,
  providerRequestContext?: unknown,
): AgentProviderOutput {
  const settled = openCodeSettleDraft<ProviderRuntimeEventInput>(event);
  const output = createProviderRuntimeEvent({
    context,
    occurredAt,
    event: settled.value,
    ...(native ? { source: { method: native.type, payload: { ...(native.id ? { id: native.id } : {}), type: native.type } } } : {}),
    ...(providerRequestContext === undefined ? {} : { providerRequestContext }),
  });
  if (output.kind === 'event') openCodeHoldFitted(output.event, settled.fitted);
  return output;
}

// ------------------------------------------------------------------------------------------------
//                Native Readers
// ------------------------------------------------------------------------------------------------

export function nativeRecord(value: OpenCodeNative | undefined): Readonly<Record<string, OpenCodeNative | undefined>> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Readonly<Record<string, OpenCodeNative | undefined>> : undefined;
}

/** An OpenCode identifier: printable ASCII without spaces, bounded. */
export function nativeId(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 && /^[\x21-\x7e]+$/u.test(value) ? value : undefined;
}

export function nativeText(value: OpenCodeNative | undefined, maximumBytes = 1_048_576): OpenCodeRawText | undefined {
  return typeof value === 'string' && !value.includes('\0') && Buffer.byteLength(value) <= maximumBytes && value.isWellFormed()
    ? value : undefined;
}

export function nativeCount(value: unknown): number | undefined {
  return Number.isSafeInteger(value) && Number(value) >= 0 ? Number(value) : undefined;
}

/** The session an event names; a shell's (`shell.created`) is in its `info.metadata`. */
export function nativeSessionIdOf(event: OpenCodeEvent): string | undefined {
  const data = event.data;
  const info = nativeRecord(data.info);
  return nativeId(data.sessionID) ?? nativeId(nativeRecord(data.form)?.sessionID) ?? nativeId(info?.sessionID)
    ?? nativeId(nativeRecord(info?.metadata)?.sessionID);
}
