// ------------------------------------------------------------------------------------------------
//                bridge.ts - The one owner of every Claude Code prompt (D1, D49, checklist 1, 3, 7, 8)
// ------------------------------------------------------------------------------------------------
// canUseTool, onElicitation and onUserDialog calls enter here at ingress, in arrival order. One request
// is open per session; the rest wait in arrival order. A prompt opens once its turn has started and its
// subject item is known. The SDK calls back as soon as it reads the prompt, before the router reaches
// the earlier frame that started the tool, so one naming a tool use, the main thread's or a subagent's,
// waits while that frame is read and not yet routed; ingress reads regardless of output capacity
// (session/inbox.ts), so the wait never depends on how fast the application reads. Claude Code writes a
// tool's frame before asking about it: once every frame the SDK decoded is read and none starts the
// tool, its subject cannot arrive, and the prompt opens against a synthetic subject. No timer decides
// it. Claude's withdrawal settles the request without a reply. A live prompt gets the application's
// answer or its own teardown reply. A late answer is refused before anything reaches Claude.
// How a prompt is shown never answers it (D55): one whose display is not representable is published
// with generic text and Claude's own option ids. Before `request.opened`, one runtime.warning per field a
// display policy or protocol bound altered names the request and the field in its context, not in text.
// No capacity condition answers a prompt: prompts wait in order without a cap. `request.opened` carries Claude's request and
// tool-use identities as provider references, and a subagent's prompt also carries that subagent's
// conversation, like the rest of its output.
// A synthetic subject (a prompt whose own item is not live) is started here with the same references
// and stays live while referenced: it completes beside `request.unavailable` when Claude's prompt is
// withdrawn, and at turn teardown once answered, so its place never depends on when the answer came.

import {
  AGENT_ERROR_CONTEXT_MAX_LENGTH, parseAgentRequestId, safeParseAgentProviderRefs, safeParseAgentRequestId,
  type AgentItemSnapshot, type AgentProviderRefs, type AgentRequestId, type AgentRequestResolution,
} from '@agen-ai/agent-protocol';
import type { AgentRequestResolutionResult } from '@agen-ai/agent-runtime';
import { createProviderRuntimeEvent } from '@agen-ai/provider-kit';

import {
  CLAUDE_CODE_IDENTIFIER_REFUSED, claudeCodeCredentialText, claudeCodeOptionalId, claudeCodePublication, type ClaudeCodeDraft,
} from '../credentials.js';
import type { ClaudeCodeWriteOwner } from '../session/callerWait.js';
import { claudeCodeError } from '../errors.js';
import { claudeCodeJoinFitted, claudeCodeProviderFitted, type ClaudeCodeFitted } from '../fit.js';
import { claudeCodeSubagentRefs } from '../session/router.js';
import type { ClaudeCodeEventInput } from '../turn/publication.js';
import {
  CLAUDE_CODE_CLOSED_PLAN_GATES, createClaudeCodeRequestDisplay,
  type ClaudeCodeBuiltRequest, type ClaudeCodePlanGates, type ClaudeCodeRequestBuilder, type ClaudeCodeRequestTurn,
  type ClaudeCodeSyntheticSubject,
} from './contracts.js';

/** Outputs are validated exactly as publication builds them; the time is never published. */
const VALIDATION_TIME = new Date(0).toISOString();

/** Display marks: a stable code, a fixed message, and the request id and field path as context, none of it display text. */
const DISPLAY_MARKS = Object.freeze({
  claude_code_request_display_altered: 'A display policy or protocol bound altered this field of a Claude Code request.',
  claude_code_request_display_generic: 'This Claude Code request is shown with generic text, because Claude\'s text could not be represented.',
});

interface Entry {
  readonly nativeRequestId: string;
  readonly toolUseId: string | undefined;
  readonly agentId: string | undefined;
  readonly signal: AbortSignal;
  readonly builder: ClaudeCodeRequestBuilder<unknown>;
  readonly cancelReply: (interrupt: boolean) => unknown;
  readonly settle: (reply: unknown) => void;
  readonly arrivedInTurn: boolean;
  readonly answer: Promise<unknown>;
  state: 'waiting' | 'open' | 'settled';
  /** Every frame decoded before the prompt was read, and none started its tool. */
  subjectAbsent: boolean;
  catchingUp: boolean;
  built?: ClaudeCodeBuiltRequest<unknown>;
  requestId?: AgentRequestId;
  turn?: ClaudeCodeRequestTurn;
  subject?: Readonly<{ snapshot: ClaudeCodeDraft<AgentItemSnapshot>; refs: AgentProviderRefs | undefined }>;
}

export interface ClaudeCodePromptInput<Reply> {
  /** Only a primary turn can have generated this callback. */
  readonly primaryActivity: boolean;
  readonly nativeRequestId: string;
  readonly toolUseId?: string;
  readonly agentId?: string;
  readonly signal: AbortSignal;
  readonly builder: ClaudeCodeRequestBuilder<Reply>;
  /** The prompt kind's teardown reply; `interrupt` only when the turn itself is interrupted. */
  readonly cancelReply: (interrupt: boolean) => Reply;
}

const unavailable = (code: string, message: string): AgentRequestResolutionResult => ({
  status: 'rejected', requestState: 'unavailable', error: claudeCodeError(code, message, 'invalid_request'),
});

// Classify the translated native reply. In particular, a dismissed auto-mode dialog is a
// completed interrupt, while an answered question can carry an updated tool input.
function negativeReply(reply: unknown): boolean {
  if (!reply || typeof reply !== 'object') return false;
  if ('behavior' in reply) return reply.behavior === 'deny' || reply.behavior === 'cancelled'
    || (reply.behavior === 'completed' && 'result' in reply && reply.result === 'interrupt');
  return 'action' in reply && (reply.action === 'cancel' || reply.action === 'decline');
}

/** The settings a permission reply changes (`updatedPermissions`: a mode, rules, directories), as the SDK's callback carries them. */
const settingUpdates = (reply: unknown): readonly Readonly<{ type?: unknown; mode?: unknown }>[] => {
  const updates = reply !== null && typeof reply === 'object' ? (reply as { updatedPermissions?: unknown }).updatedPermissions : undefined;
  return Array.isArray(updates) ? updates.filter((update): update is { type?: unknown; mode?: unknown } => update !== null && typeof update === 'object') : [];
};

/** A subagent's conversation, as the rest of its output carries it; omitted when the protocol cannot carry it. */
function subagentRefs(agentId: string | undefined): AgentProviderRefs {
  if (agentId === undefined) return {};
  try { return claudeCodeSubagentRefs(agentId); } catch { return {}; }
}

/**
 * Claude's request and tool-use identities verbatim, and the asking subagent's conversation; one the protocol cannot carry, or
 * one equal to a protected value, is omitted.
 */
function providerRefs(entry: Entry, outputs: ClaudeCodeRequestTurn['outputs']): AgentProviderRefs | undefined {
  const natives = [['requestId', entry.nativeRequestId], ...(entry.toolUseId === undefined ? [] : [['itemId', entry.toolUseId]])] as const;
  const shown = natives.filter(([, value]) => claudeCodeOptionalId(value) !== undefined);
  if (shown.length < natives.length) outputs.event(CLAUDE_CODE_IDENTIFIER_REFUSED);
  const refs = Object.fromEntries(shown.filter(([key, value]) => safeParseAgentProviderRefs({ [key]: value }).success));
  const all = { ...subagentRefs(entry.agentId), ...refs };
  return Object.keys(all).length > 0 ? all as AgentProviderRefs : undefined;
}

function syntheticSnapshot(itemId: string, subject: ClaudeCodeSyntheticSubject, requester: ClaudeCodeFitted | undefined): ClaudeCodeDraft<AgentItemSnapshot> {
  if (subject.command) {
    return { itemId, itemKind: 'command_execution', status: 'in_progress', title: subject.title,
      ...(subject.command.summary ? { details: { commandSummary: subject.command.summary } } : {}) } as ClaudeCodeDraft<AgentItemSnapshot>;
  }
  const details = {
    ...(subject.toolName ? { toolName: subject.toolName } : {}),
    ...(requester ? { actionSummary: claudeCodeJoinFitted('Requested by Claude Code subagent ', requester) } : {}),
  };
  return {
    itemId, itemKind: 'dynamic_tool_call', status: 'in_progress', title: subject.title,
    ...(Object.keys(details).length > 0 ? { details } : {}),
  } as ClaudeCodeDraft<AgentItemSnapshot>;
}

export function createClaudeCodeRequestBridge(input: {
  readonly nonce: string;
  readonly capabilities: () => ReadonlySet<string>;
  readonly planGates?: () => ClaudeCodePlanGates;
  /** Close has begun: a reply that changes Claude's settings is no longer delivered (the session owner's gate). */
  readonly closing?: () => boolean;
  /** A controlled session cannot transfer an earlier callback into its only turn. */
  readonly admit?: (primaryActivity: boolean) => boolean;
  /** A controlled launch rechecks consent before the SDK receives an affirmative reply. */
  readonly checkReply?: () => void;
  /** A delivered reply sets Claude's permission mode: the session's mode controller accounts for it (no setter is sent). */
  readonly delivered?: (mode: string) => void;
  readonly handoff?: (owner: ClaudeCodeWriteOwner | undefined, send: () => void) => void;
}) {
  const entries: Entry[] = [];
  const answered: Entry[] = [];
  const settled = new Set<string>();
  let turn: ClaudeCodeRequestTurn | undefined;
  let occurrence = 0;
  let closed = false;

  function finish(entry: Entry, reply: unknown, owner?: ClaudeCodeWriteOwner): void {
    if (entry.state === 'settled') return;
    entry.state = 'settled';
    const index = entries.indexOf(entry);
    if (index >= 0) entries.splice(index, 1);
    if (entry.requestId) settled.add(entry.requestId);
    entry.built = undefined;
    if (reply !== null && input.handoff) input.handoff(owner, () => entry.settle(reply));
    else entry.settle(reply);
  }

  function endSubject(entry: Entry, status: 'completed' | 'canceled'): void {
    const subject = entry.subject;
    entry.subject = undefined;
    const outputs = entry.turn?.outputs;
    if (!subject || !outputs || outputs.ended) return;
    outputs.event({ type: 'item.completed', payload: { ...subject.snapshot, status }, ...(subject.refs ? { providerRefs: subject.refs } : {}) });
  }

  function endAnswered(status: 'completed' | 'canceled'): void {
    for (const entry of answered.splice(0)) endSubject(entry, status);
  }

  function retire(entry: Entry, interrupt: boolean): void {
    const wasOpen = entry.state === 'open';
    const outputs = entry.turn?.outputs;
    // All three SDK prompt callbacks use null to skip their transport write.
    finish(entry, entry.signal.aborted ? null : entry.cancelReply(interrupt));
    if (wasOpen && outputs && !outputs.ended && entry.requestId) {
      outputs.event({ type: 'request.unavailable', payload: { requestId: entry.requestId, reason: 'withdrawn' } });
      endSubject(entry, 'canceled');
      outputs.event({ type: 'turn.state_changed', payload: { state: 'running' } });
    }
  }

  /** Build with Claude's text, or else with generic text: the first whose every output is valid is published. */
  function build(entry: Entry, current: ClaudeCodeRequestTurn, requestId: AgentRequestId, refs: AgentProviderRefs | undefined) {
    const subjectItemId = current.subjectItemId(entry.toolUseId, entry.agentId);
    // Quoted in text, Claude's subagent id is settled there as one native value; its id fields stay verbatim.
    const requester = entry.agentId === undefined ? undefined : claudeCodeJoinFitted('claude-task:', claudeCodeCredentialText(entry.agentId));
    const syntheticItemId = `claude-request-subject:${input.nonce}:${occurrence}`;
    for (const shows of [true, false]) {
      const display = createClaudeCodeRequestDisplay(shows);
      try {
        const built = entry.builder({
          requestId, turn: current, subjectItemId, syntheticItemId, requester, capabilities: input.capabilities(),
          planGates: input.planGates?.() ?? CLAUDE_CODE_CLOSED_PLAN_GATES, display,
        });
        const snapshot = built.synthetic ? syntheticSnapshot(syntheticItemId, built.synthetic, requester) : undefined;
        const context = { sessionId: current.outputs.sessionId, turnId: current.outputs.turnId };
        const valid = (event: ClaudeCodeEventInput) => createProviderRuntimeEvent({ context, occurredAt: VALIDATION_TIME,
          event: { ...event, payload: claudeCodePublication(event.payload) } as never });
        if (snapshot) valid({ type: 'item.started', payload: snapshot, ...(refs ? { providerRefs: refs } : {}) });
        for (const event of built.events ?? []) valid(event);
        valid({ type: 'request.opened', payload: { request: built.request }, ...(refs ? { providerRefs: refs } : {}) });
        return { built, snapshot, altered: display.altered, generic: !shows };
      } catch {
        // Not representable with this display: the next one shows no native text.
      }
    }
    return undefined;
  }

  function open(entry: Entry, current: ClaudeCodeRequestTurn): void {
    occurrence += 1;
    const base = `claude:${input.nonce}:${current.ordinal}:${occurrence}`;
    const named = claudeCodeOptionalId(entry.nativeRequestId) === undefined ? undefined : safeParseAgentRequestId(`${base}:${entry.nativeRequestId}`);
    const requestId = named?.success && named.data.length <= AGENT_ERROR_CONTEXT_MAX_LENGTH ? named.data : parseAgentRequestId(base);
    const refs = providerRefs(entry, current.outputs);
    const result = build(entry, current, requestId, refs);
    entry.turn = current;
    entry.state = 'open';
    if (!result) {
      current.outputs.event({ type: 'runtime.warning', payload: { code: 'claude_code_request_unrepresentable',
        message: claudeCodeProviderFitted('A Claude Code prompt could not be represented; it stays with Claude until Claude withdraws it or the turn ends.') } });
      return;
    }
    const { built, snapshot, altered, generic } = result;
    entry.requestId = requestId;
    const mark = (code: keyof typeof DISPLAY_MARKS, status: string) => current.outputs.event({ type: 'runtime.warning',
      payload: { code, message: claudeCodeProviderFitted(DISPLAY_MARKS[code]), context: { operation: 'request.opened', component: requestId, status } } });
    if (generic) mark('claude_code_request_display_generic', 'request');
    for (const field of altered) mark('claude_code_request_display_altered', field);
    for (const field of current.subjectDisplayAltered(entry.toolUseId, entry.agentId)) {
      mark('claude_code_request_display_altered', `subject.item.${field}`);
    }
    if (snapshot) {
      entry.subject = { snapshot, refs };
      current.outputs.event({ type: 'item.started', payload: snapshot, ...(refs ? { providerRefs: refs } : {}) });
    }
    for (const output of built.before) current.outputs.publish(output);
    for (const event of built.events ?? []) current.outputs.event(event);
    current.outputs.event({ type: 'request.opened', payload: { request: built.request }, ...(refs ? { providerRefs: refs } : {}) });
    entry.built = built;
    current.outputs.event({ type: 'turn.state_changed', payload: { state: 'waiting_for_request', requestId } });
  }

  function pump(): void {
    if (closed || !turn || entries.some((entry) => entry.state === 'open')) return;
    const head = entries.find((entry) => entry.state === 'waiting');
    if (!head) return;
    const toolUseId = head.toolUseId;
    if (toolUseId !== undefined && !head.subjectAbsent && !turn.toolKnown(toolUseId)) {
      if (turn.toolArriving(toolUseId) || head.catchingUp) return;
      head.catchingUp = true;
      const current = turn;
      void current.caughtUp().then(() => {
        head.catchingUp = false;
        if (head.state !== 'waiting' || turn !== current) return;
        head.subjectAbsent = !current.toolKnown(toolUseId) && !current.toolArriving(toolUseId);
        pump();
      });
      return;
    }
    open(head, turn);
  }

  return Object.freeze({
    /** Called from the SDK prompt callbacks; resolves with the reply the SDK callback returns. */
    enter<Reply>(prompt: ClaudeCodePromptInput<Reply>): Promise<Reply | null> {
      const admitted = !closed && (input.admit?.(prompt.primaryActivity) ?? true);
      if (prompt.signal.aborted) return Promise.resolve(null);
      const existing = entries.find((entry) => entry.nativeRequestId === prompt.nativeRequestId);
      if (existing) return existing.answer as Promise<Reply | null>;
      if (!admitted) {
        const reply = prompt.cancelReply(false);
        if (reply !== null && input.handoff) return new Promise((resolve) => input.handoff!(undefined, () => resolve(reply)));
        return Promise.resolve(reply);
      }
      let settle!: (reply: unknown) => void;
      const answer = new Promise<unknown>((resolve) => { settle = resolve; });
      const entry: Entry = {
        nativeRequestId: prompt.nativeRequestId, toolUseId: prompt.toolUseId, agentId: prompt.agentId,
        signal: prompt.signal, builder: prompt.builder as ClaudeCodeRequestBuilder<unknown>,
        cancelReply: prompt.cancelReply, settle, answer, arrivedInTurn: turn !== undefined,
        state: 'waiting', subjectAbsent: false, catchingUp: false,
      };
      entries.push(entry);
      prompt.signal.addEventListener('abort', () => { retire(entry, false); pump(); }, { once: true });
      pump();
      return answer as Promise<Reply | null>;
    },
    /** The turn has published `turn.started`; waiting prompts may open in it. */
    attach(current: ClaudeCodeRequestTurn): void {
      turn = current;
      pump();
    },
    /** A tool item just started, or a frame was routed; a prompt waiting for its subject may open. */
    subjectsChanged(): void {
      pump();
    },
    /** Turn teardown: every prompt that arrived during the turn gets its kind's teardown reply. */
    detach(interrupt: boolean): void {
      for (const entry of [...entries]) if (entry.arrivedInTurn || entry.state === 'open') retire(entry, interrupt);
      endAnswered(interrupt ? 'canceled' : 'completed');
      turn = undefined;
    },
    resolve(resolution: AgentRequestResolution, owner?: ClaudeCodeWriteOwner, signal?: AbortSignal): AgentRequestResolutionResult {
      const entry = entries.find((candidate) => candidate.requestId === resolution.requestId && candidate.state === 'open');
      if (!entry || !entry.built) {
        return unavailable('claude_code_request_unavailable', settled.has(resolution.requestId)
          ? 'This Claude Code request was already settled.' : 'This Claude Code request is not open.');
      }
      if (entry.signal.aborted) {
        retire(entry, false);
        pump();
        return unavailable('claude_code_request_withdrawn', 'Claude Code withdrew this request.');
      }
      const reply = entry.built.reply(resolution);
      if (reply !== null && typeof reply === 'object' && 'refused' in reply) {
        return { status: 'rejected', requestState: 'pending', error: (reply as { refused: never }).refused };
      }
      // Decided in the step that hands the reply to Claude's callback: once close began, no reply changes Claude's settings.
      const updates = settingUpdates(reply);
      if (input.checkReply && !negativeReply(reply)) {
        let authorized = false;
        try { input.checkReply(); authorized = true; } catch { /* Keep the host's failure private. */ }
        // Consent callbacks may synchronously withdraw, close or answer the request.
        if (entry.state !== 'open' || entry.signal.aborted) {
          return unavailable('claude_code_request_unavailable', 'This Claude Code request is no longer open.');
        }
        // A different prompt can begin while the host is deciding. Recheck
        // admission without treating this answer as a new primary callback.
        if (!authorized || input.admit?.(false) === false || signal?.aborted || input.closing?.()) {
          return { status: 'rejected', requestState: 'pending', error: claudeCodeError('claude_code_reply_not_authorized',
            'This Claude Code reply was not authorized. Deny or cancel the request.', 'invalid_request') };
        }
      }
      if (updates.length > 0 && input.closing?.()) {
        return { status: 'rejected', requestState: 'pending', error: claudeCodeError('claude_code_session_closing',
          'The Claude Code session is closing, so a reply that changes its settings is not sent; the request is withdrawn as it closes.', 'invalid_request') };
      }
      const outputs = entry.turn?.outputs;
      for (const update of updates) if (update.type === 'setMode' && typeof update.mode === 'string') input.delivered?.(update.mode);
      finish(entry, reply, owner);
      if (entry.subject) answered.push(entry);
      if (outputs && !outputs.ended) outputs.event({ type: 'turn.state_changed', payload: { state: 'running' } });
      pump();
      return { status: 'delivered' };
    },
    close(): void {
      closed = true;
      for (const entry of [...entries]) retire(entry, false);
      endAnswered('canceled');
      turn = undefined;
    },
    get pending(): number {
      return entries.length;
    },
  });
}

export type ClaudeCodeRequestBridge = ReturnType<typeof createClaudeCodeRequestBridge>;
