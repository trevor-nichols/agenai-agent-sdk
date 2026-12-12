// ------------------------------------------------------------------------------------------------
//                contracts.ts - Shapes shared by the Claude Code request mappers and the bridge
// ------------------------------------------------------------------------------------------------
// Builders publish native text only through the request's display (displayText, recording each field
// whose shown value differs from Claude's, D55) and native values only through claudeCodeChoiceValues
// (a structural value verbatim, a model-written one as a keyed-hash local id, or a positional value when
// the protocol cannot carry either), so no native string or value reaches a request without one of the
// two, and no change goes unmarked.

import { createHmac, randomBytes } from 'node:crypto';

import { safeParseAgentRequestFieldId, type AgentError, type AgentRequest, type AgentRequestId, type AgentRequestResolution } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

import { claudeCodeCredentialText, settleClaudeCodeValue, type ClaudeCodeDraft } from '../credentials.js';
import { CLAUDE_CODE_DISPLAY_FIELDS, claudeCodeDisplayCut, hasClaudeCodeApplicationPolicy, type ClaudeCodeTextField } from '../displayText.js';
import {
  claudeCodeNonEmpty, claudeCodeProjectionText, claudeCodeStructuralText, claudeCodeProviderText, fitClaudeCodePublished, joinClaudeCodePublished,
  trimClaudeCodePublished, type ClaudeCodeFitted, type ClaudeCodePublishedText,
} from '../fit.js';
import type { ClaudeCodeEventInput, ClaudeCodeTurnOutputs } from '../turn/publication.js';

/**
 * One part of a composed request field: provider text; a name or path Claude sent (`verbatim`, credentials replaced); a
 * structural value (`structural`: a native schema's `const`, enum member, default or property name, or one of Claude's enum
 * members or model ids), published byte for byte and never judged; Claude's display text for `role`, with `shown` when that
 * value was already displayed for another field (one projection each); or text already fitted (`fitted`), its parts kept.
 */
export type ClaudeCodeFieldPart = string | Readonly<{ verbatim: unknown }> | Readonly<{ structural: unknown }>
  | Readonly<{ raw: unknown; role: ClaudeCodeTextField; shown?: ClaudeCodeFitted }> | Readonly<{ fitted: ClaudeCodeFitted }>;

/** Groups of parts with `separator` between them, empty groups dropped. */
export const claudeCodeJoinedParts = (groups: readonly (readonly ClaudeCodeFieldPart[])[], separator: string): readonly ClaudeCodeFieldPart[] =>
  groups.filter((group) => group.length > 0).flatMap((group, index) => (index === 0 ? group : [separator, ...group]));

/** One request's view of Claude's text: what it shows, and the request fields a policy or bound altered. */
export interface ClaudeCodeRequestDisplay {
  /** Claude's text for `field` through displayText (settled whole, then fitted within `maximum`); recorded when shown differently from Claude's (credentials aside). */
  text(raw: unknown, role: ClaudeCodeTextField, field: string, maximum?: number): ClaudeCodeFitted | undefined;
  /** An enum, identifier or path shown exactly as Claude sent it: credentials replaced, never the display policy. */
  verbatim(raw: unknown): ClaudeCodeFitted | undefined;
  /**
   * A structural value (see `ClaudeCodeFieldPart`): byte for byte, never the guard's text rules or the display policy, and left
   * out (recorded) when it does not fit `maximum` whole.
   */
  structural(raw: unknown, bound?: Readonly<{ maximum: number; field: string }>): ClaudeCodeFitted | undefined;
  /**
   * Groups of parts, `separator` between those that show anything, within `maximum`: each of Claude's values is settled
   * whole as its own value, the published parts are joined with the provider's text, and the joined result is fitted, a display
   * policy's projection kept whole or left out. Recorded when anything is cut or left out.
   */
  compose(groups: readonly (readonly ClaudeCodeFieldPart[])[], separator: string, maximum: number, field: string): ClaudeCodeFitted;
  /** A field the provider could not carry whole (overflow). */
  mark(field: string): void;
  readonly altered: readonly string[];
}

const NOTHING = claudeCodeProviderText('');
const joined = (text: ClaudeCodePublishedText) => text.map((part) => part.text).join('');

/** `shows: false` is the fallback display: no native text, so every builder uses its generic text. */
export function createClaudeCodeRequestDisplay(shows: boolean): ClaudeCodeRequestDisplay {
  const altered = new Set<string>();
  function text(raw: unknown, role: ClaudeCodeTextField, field: string, maximum?: number): ClaudeCodeFitted | undefined {
    if (typeof raw !== 'string') return undefined;
    const shown = shows ? claudeCodeDisplayCut(raw, role, maximum).text : undefined;
    if (raw !== '' && shown?.text !== claudeCodeCredentialText(raw).text) altered.add(field);
    return shown;
  }
  /** A part's published text, settled whole as its own value. */
  function part(entry: ClaudeCodeFieldPart, field: string, projected: boolean): ClaudeCodePublishedText {
    if (typeof entry === 'string') return claudeCodeProviderText(entry);
    if ('verbatim' in entry) return typeof entry.verbatim === 'string' ? settleClaudeCodeValue(entry.verbatim) : NOTHING;
    if ('structural' in entry) return typeof entry.structural === 'string' ? claudeCodeStructuralText(entry.structural) : NOTHING;
    if ('fitted' in entry) return entry.fitted.parts;
    if (typeof entry.raw !== 'string' || entry.raw === '') return NOTHING;
    if (projected) {
      const shown = entry.shown ?? text(entry.raw, entry.role, field);
      return shown === undefined ? NOTHING : claudeCodeProjectionText(shown.text);
    }
    const form = CLAUDE_CODE_DISPLAY_FIELDS[entry.role]?.[1] ?? 'free';
    if (!shows || (form === 'whole' && entry.raw !== entry.raw.trim())) {
      altered.add(field);
      return NOTHING;
    }
    const settled = settleClaudeCodeValue(entry.raw);
    const shown = form === 'free' ? settled : trimClaudeCodePublished(settled);
    if (joined(shown) !== claudeCodeCredentialText(entry.raw).text) altered.add(field);
    return shown;
  }
  return {
    text,
    verbatim(raw) {
      return typeof raw === 'string' && raw !== '' ? claudeCodeCredentialText(raw) : undefined;
    },
    structural(raw, bound) {
      if (typeof raw !== 'string' || raw === '') return undefined;
      const { fitted, truncated } = fitClaudeCodePublished(claudeCodeStructuralText(raw), bound?.maximum ?? Number.POSITIVE_INFINITY);
      if (truncated && bound) altered.add(bound.field);
      return claudeCodeNonEmpty(fitted);
    },
    compose(groups, separator, maximum, field) {
      const projected = shows && hasClaudeCodeApplicationPolicy();
      const parts: ClaudeCodePublishedText[] = [];
      for (const group of groups) {
        const shown = joinClaudeCodePublished(...group.map((entry) => part(entry, field, projected)));
        if (shown.length === 0) continue;
        if (parts.length > 0) parts.push(claudeCodeProviderText(separator));
        parts.push(shown);
      }
      const { fitted, truncated } = fitClaudeCodePublished(joinClaudeCodePublished(...parts), maximum, 'end');
      if (truncated) altered.add(field);
      return fitted;
    },
    mark(field) {
      altered.add(field);
    },
    get altered() {
      return [...altered];
    },
  };
}

/** A synthetic subject's displayed values, each produced once by the builder that owns the raw value. */
export interface ClaudeCodeSyntheticSubject {
  readonly title: ClaudeCodeFitted;
  readonly toolName?: ClaudeCodeFitted;
  /** A Bash call's subject is a command item; its exact command, when the protocol's summary can carry it. */
  readonly command?: Readonly<{ summary?: ClaudeCodeFitted }>;
}

/** What a native prompt becomes once its turn and subject are known. */
export interface ClaudeCodeBuiltRequest<Reply> {
  readonly request: ClaudeCodeDraft<AgentRequest>;
  /** Outputs published before `request.opened`, such as a plan artifact. */
  readonly before: readonly AgentProviderOutput[];
  /** Events published after `before` and before `request.opened`, stamped by the turn's injected clock. */
  readonly events?: readonly ClaudeCodeEventInput[];
  /** Set when the request's subject is `syntheticItemId`; the bridge owns that item's lifetime. */
  readonly synthetic?: ClaudeCodeSyntheticSubject;
  /** Claude's own reply for the application's exact answer, or a definitive refusal that keeps it pending. */
  readonly reply: (resolution: AgentRequestResolution) => Reply | Readonly<{ refused: AgentError }>;
}

/** The turn a prompt opens in: its outputs and the item that a tool or subagent prompt is about. */
export interface ClaudeCodeRequestTurn {
  readonly ordinal: number;
  readonly outputs: ClaudeCodeTurnOutputs;
  readonly subjectItemId: (toolUseId: string | undefined, agentId: string | undefined) => string | undefined;
  readonly subjectDisplayAltered: (toolUseId: string | undefined, agentId: string | undefined) => readonly string[];
  readonly toolKnown: (toolUseId: string) => boolean;
  /** The frame starting this tool use is read and not yet routed. */
  readonly toolArriving: (toolUseId: string) => boolean;
  /** Resolves once every frame the SDK had decoded is read. */
  readonly caughtUp: () => Promise<void>;
}

/** Claude's own gates for its plan-approval rows (see plan.ts); unknown gates read as closed. */
export interface ClaudeCodePlanGates {
  /** The session was launched with bypassPermissions available. */
  readonly bypassPermissions: boolean;
  /** Auto mode is available and the mode before plan mode was `auto`. */
  readonly autoMode: boolean;
}

export const CLAUDE_CODE_CLOSED_PLAN_GATES: ClaudeCodePlanGates = Object.freeze({ bypassPermissions: false, autoMode: false });

export interface ClaudeCodeRequestContext {
  readonly requestId: AgentRequestId;
  readonly turn: ClaudeCodeRequestTurn;
  /** An open item for the prompt's subject, or undefined when the builder must use `syntheticItemId`. */
  readonly subjectItemId: string | undefined;
  readonly syntheticItemId: string;
  /** The requesting subagent, for text: its collaboration id with Claude's id settled as text, when a subagent asked. */
  readonly requester: ClaudeCodeFitted | undefined;
  /** Capabilities Claude advertised in its latest init, for optional reply fields. */
  readonly capabilities: ReadonlySet<string>;
  readonly planGates: ClaudeCodePlanGates;
  readonly display: ClaudeCodeRequestDisplay;
}

export type ClaudeCodeRequestBuilder<Reply> = (context: ClaudeCodeRequestContext) => ClaudeCodeBuiltRequest<Reply>;

export const CLAUDE_CODE_NATIVE_CANCEL_TEXT =
  'The application did not answer this request before it ended, so Claude Code treated it as declined.';

const LOCAL_KEY = randomBytes(32);

/**
 * Provider-owned choice values, in Claude's order, each routing back to Claude's exact value, which stays internal for the answer.
 * A structural value (a schema's `const` or enum member, which the server generated) is Claude's own, verbatim. A value the model
 * wrote (an `AskUserQuestion` label) is text by origin, so its value is a local id derived by a keyed hash, never the text itself.
 * When the protocol cannot carry a value, `option-<n>`.
 */
export function claudeCodeChoiceValues(natives: readonly string[], structural = false): readonly string[] {
  const used = new Set<string>();
  const usable = (value: string) => value.length <= 160 && !used.has(value) && safeParseAgentRequestFieldId(value).success;
  return natives.map((native, index) => {
    let value = structural ? native : `option-${createHmac('sha256', LOCAL_KEY).update(native).digest('hex').slice(0, 16)}`;
    for (let position = index + 1; !usable(value); position += 1) value = `option-${position}`;
    used.add(value);
    return value;
  });
}
