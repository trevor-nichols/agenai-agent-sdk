// ------------------------------------------------------------------------------------------------
//                permissions.ts - OpenCode `permission.asked` as approvals with OpenCode's own replies
// ------------------------------------------------------------------------------------------------

import {
  AGENT_APPROVAL_DESCRIPTION_MAX_LENGTH,
  AGENT_APPROVAL_LABEL_MAX_LENGTH,
  AGENT_PROTOCOL_TEXT_MAX_LENGTH,
  parseAgentApprovalOptionId,
  type AgentApprovalOption,
  type AgentRequest,
  type AgentRequestResolution,
} from '@agen-ai/agent-protocol';

import type { OpenCodeDisplay } from '../displayText.js';
import type { OpenCodeEvent } from '../events/stream.js';
import { nativeId, nativeRecord, type OpenCodeToolState } from '../events/types.js';
import type { OpenCodeDraft } from '../fittedPositions.js';
import { openCodeTextOf, type OpenCodeFittedText } from '../fittedText.js';
import type { OpenCodeNative, OpenCodeRawText } from '../raw.js';
import type { OpenCodeOpenRequest } from '../requestLedger.js';
import { OPENCODE_PERMISSION_SOURCE } from '../tolerance.js';
import { openCodeRequestText, type OpenCodeRequestChange } from './displayMark.js';
import type { OpenCodeRequestReply } from './types.js';

export { OPENCODE_PERMISSION_DISPLAY_ALTERED } from './displayMark.js';

/** OpenCode's three replies, with the labels of OpenCode's own prompt (`permissionOptionLabel`, `packages/tui/src/util/permission.ts`). */
const REPLIES = Object.freeze({
  once: 'Allow once',
  always: 'Always allow',
  reject: 'Reject',
} as const);

export interface OpenCodePermissionAsk extends Pick<OpenCodeOpenRequest, 'nativeId' | 'sessionId'> {
  readonly action: OpenCodeNative | undefined;
  readonly resources: OpenCodeNative | undefined;
  readonly save: OpenCodeNative | undefined;
  readonly toolCallId?: string;
  readonly toolMessageId?: string;
}

/** OpenCode's request identity and any scope fields it sent. */
export function parseOpenCodePermissionAsk(event: OpenCodeEvent, identity: OpenCodeOpenRequest): OpenCodePermissionAsk {
  const source = nativeRecord(event.data.source);
  const tool = OPENCODE_PERMISSION_SOURCE.read(source?.type) === 'tool' ? source : undefined;
  const toolCallId = nativeId(tool?.id);
  const toolMessageId = nativeId(tool?.messageID);
  return Object.freeze({
    nativeId: identity.nativeId, sessionId: identity.sessionId, action: event.data.action, resources: event.data.resources, save: event.data.save,
    ...(toolCallId ? { toolCallId } : {}),
    ...(toolMessageId ? { toolMessageId } : {}),
  });
}

/** OpenCode offers remembrance for nonempty save lists. An unreadable save list cannot rule it out. */
function openCodePermissionOffersAlways(ask: OpenCodePermissionAsk): boolean {
  return ask.save !== undefined && (!Array.isArray(ask.save) || ask.save.length > 0);
}

type Piece = string | Readonly<{ name: string; shown: OpenCodeFittedText; raw: OpenCodeRawText; field: string }>;

/** One scope part as the application may see it, with its original native field position. */
function shownPart(display: OpenCodeDisplay, value: OpenCodeNative | undefined, field: string, name: string, changes: OpenCodeRequestChange[]): Piece | undefined {
  if (typeof value !== 'string') {
    changes.push({ part: name, change: 'unreadable' });
    return undefined;
  }
  const written = display.credentials.redact(value);
  if (!written.trim()) return written;
  const shown = display.text(value, Number.MAX_SAFE_INTEGER, field);
  if (shown === undefined) {
    changes.push({ part: name, change: 'hidden' });
    return undefined;
  }
  if (shown.text !== written) changes.push({ part: name, change: 'altered' });
  return { name, shown, raw: value, field };
}

function shownList(display: OpenCodeDisplay, list: OpenCodeNative | undefined, field: string, name: string, changes: OpenCodeRequestChange[]): Piece[] {
  if (!Array.isArray(list)) {
    changes.push({ part: name, change: 'unreadable' });
    return [];
  }
  return list.flatMap((value, index) => shownPart(display, value, field, `${name}[${index}]`, changes) ?? []);
}

/**
 * Scope text within `maximum`: whole when it fits. Otherwise the pieces in order within what the marker leaves, the
 * OpenCode piece the bound falls in cut from its raw text, where its value then ends (D56), and only then the marker.
 */
function fitted(display: OpenCodeDisplay, pieces: readonly Piece[], maximum: number, changes: OpenCodeRequestChange[]): OpenCodeFittedText {
  const whole = joined(display, pieces.map((piece) => (typeof piece === 'string' ? piece : piece.shown)));
  if (whole.text.length <= maximum) return whole;
  const kept: (string | OpenCodeFittedText)[] = [];
  let length = 0;
  let cut = pieces.length;
  for (const [index, piece] of pieces.entries()) {
    const room = maximum - '…'.length - length;
    const text = typeof piece === 'string' ? piece : piece.shown;
    if (openCodeTextOf(text).length <= room) {
      kept.push(text);
      length += openCodeTextOf(text).length;
      continue;
    }
    if (typeof piece !== 'string' && room > 0) kept.push(display.text(piece.raw, room, piece.field) ?? '');
    cut = index;
    break;
  }
  for (const [index, piece] of pieces.entries()) if (index >= cut && typeof piece !== 'string') changes.push({ part: piece.name, change: 'truncated' });
  return joined(display, [joined(display, kept), '…'], false);
}

/** Pieces as one text, fitted pieces' spans kept and strings settled as raw, trailing space cut unless `trimmed` is false, as shown. */
function joined(display: OpenCodeDisplay, pieces: readonly (string | OpenCodeFittedText)[], trimmed = true): OpenCodeFittedText {
  const settled = display.credentials.join(pieces);
  const text = trimmed ? settled.text.trimEnd() : settled.text;
  return display.credentials.published({ text, spans: settled.spans.filter(([, end]) => end <= text.length) }, true);
}

export interface OpenCodePermissionRequest {
  readonly request: OpenCodeDraft<AgentRequest>;
  readonly answer: (resolution: AgentRequestResolution) => OpenCodeRequestReply;
  /** The parts of OpenCode's scope the display policy altered or hid, or the protocol's bound cut, by OpenCode's field name. */
  readonly changes: readonly OpenCodeRequestChange[];
}

/**
 * An approval with OpenCode's own reply values as option ids and every option OpenCode's own prompt offers: `always`
 * exactly when OpenCode sent patterns to save, which it keeps as project rules itself (provider-managed remembrance).
 * The prompt and `always`'s explanation show OpenCode's action, resources and patterns as the display policy shows
 * them, within the protocol's bounds (cut with `…`); `changes` names every part the policy altered or hid or a bound
 * cut, and the application, which owns the policy, decides how to treat such a prompt. Nothing is refused here.
 */
export function openCodePermissionRequest(input: {
  readonly ask: OpenCodePermissionAsk;
  readonly requestId: AgentRequest['requestId'];
  readonly tool: Pick<OpenCodeToolState, 'itemId' | 'snapshot'>;
  readonly subagent: boolean;
  readonly display: OpenCodeDisplay;
  readonly fallback?: boolean;
}): OpenCodePermissionRequest {
  const { ask, display } = input;
  const changes: OpenCodeRequestChange[] = [];
  const action = input.fallback ? undefined : shownPart(display, ask.action, 'permission.action', 'action', changes);
  const resources = input.fallback ? [] : shownList(display, ask.resources, 'permission.resource', 'resources', changes);
  const saved = input.fallback || ask.save === undefined ? [] : shownList(display, ask.save, 'permission.pattern', 'save', changes);
  const hasSave = openCodePermissionOffersAlways(ask);
  const asks = input.subagent ? 'An OpenCode subagent asks for permission' : 'OpenCode asks for permission';
  const prompt = fitted(display, [asks, ...(action === undefined ? [] : [' to use ', action]),
    ...(resources.length ? resources.flatMap((resource, index) => [index === 0 ? ': ' : ', ', resource]) : ['.'])], AGENT_PROTOCOL_TEXT_MAX_LENGTH, changes);
  const replies = (Object.entries(REPLIES) as [keyof typeof REPLIES, string][]).filter(([reply]) => hasSave || reply !== 'always');
  const explanation = !hasSave ? '' : fitted(display, ['OpenCode saves this approval as a project rule it keeps itself:',
    ...(action === undefined ? [] : [' ', action]), ...saved.flatMap((pattern, index) => [index === 0 ? ' ' : ', ', pattern])],
  AGENT_APPROVAL_DESCRIPTION_MAX_LENGTH, changes);
  const options: OpenCodeDraft<AgentApprovalOption>[] = replies.map(([reply, label]) => ({
    optionId: parseAgentApprovalOptionId(reply),
    label,
    decision: reply === 'reject' ? 'denied' : 'approved',
    consequence: reply === 'always'
      ? {
          kind: 'provider_managed_remembrance',
          duration: { kind: 'unknown' },
          applicability: { kind: 'unknown' },
          explanation,
        }
      : { kind: 'scoped', persistence: 'once', scope: { kind: 'exact_action' } },
  }));
  const kind = input.tool.snapshot.itemKind === 'command_execution' ? 'command'
    : input.tool.snapshot.itemKind === 'file_change' ? 'file_change' : 'tool';
  // The tool's title as its item published it, cut by the one fitter; a cut title is marked like any cut part.
  const named = input.tool.snapshot.title ?? '';
  const tool = typeof named === 'string' ? display.credentials.settleValue(named) : named;
  const title = display.excerpt(tool, AGENT_APPROVAL_LABEL_MAX_LENGTH);
  if (title !== undefined && title.text !== display.excerpt(tool, Number.MAX_SAFE_INTEGER)?.text) changes.push({ part: 'title', change: 'truncated' });
  const request: OpenCodeDraft<AgentRequest> = {
    requestKind: 'approval',
    requestId: input.requestId,
    prompt,
    subject: { kind, title: title ?? openCodeRequestText(display, 'OpenCode tool'), itemId: input.tool.itemId },
    options,
  };
  return {
    request,
    changes,
    answer(resolution) {
      if (resolution.requestKind !== 'approval') throw new Error('opencode_permission_resolution_invalid');
      if (resolution.disposition === 'canceled') return { kind: 'permission', decision: 'reject' };
      const decision = resolution.optionId as string;
      if (!replies.some(([reply]) => reply === decision)) throw new Error('opencode_permission_option_unoffered');
      return { kind: 'permission', decision: decision as keyof typeof REPLIES };
    },
  };
}
