// ------------------------------------------------------------------------------------------------
//                prompt.ts - Controlled Claude Code prompt submission and reply ownership
// ------------------------------------------------------------------------------------------------

import { isDeepStrictEqual } from 'node:util';

import {
  AGENT_PROTOCOL_COLLECTION_MAX_LENGTH, AGENT_PROTOCOL_ID_MAX_LENGTH, AGENT_PROTOCOL_TURN_INPUT_CONTENT_BYTES_LIMIT, parseAgentTurnInputContent,
} from '@agen-ai/agent-protocol';
import type { AgentProviderStartTurnInput } from '@agen-ai/agent-runtime';
import { ControlError, controlReason } from '@agen-ai/provider-kit';
import { snapshotControlData } from '@agen-ai/provider-kit/node';

import { claudeCodeModeConflict } from '../../controlTypes.js';
import { claudeCodeOptionalId } from '../credentials.js';
import { nativeArray, nativeRecord, nativeString, type ClaudeCodeUserMessage, type NativeRecord } from '../sdk/contracts.js';
import type { ClaudeCodeSessionCore } from '../session/core.js';
import type { ClaudeCodeControlRuntime } from './runtime.js';

export function captureClaudeCodeTurn(control: ClaudeCodeControlRuntime, turn: AgentProviderStartTurnInput) {
  const { turnId, interactionMode, output, signal, onProviderExecutionStarted } = turn;
  const expected = control.selection.permissionMode === 'plan' ? 'plan' : 'default';
  if (interactionMode !== expected || output !== undefined || 'composed' in turn || 'onDispatched' in turn) {
    throw new ControlError('mismatch', 'send');
  }
  const { parts } = parseAgentTurnInputContent({ parts: snapshotControlData(turn.parts, AGENT_PROTOCOL_TURN_INPUT_CONTENT_BYTES_LIMIT) });
  if (parts.some(part => part.type !== 'text')) throw new ControlError('unsupported', 'send');
  return Object.freeze({ turnId, interactionMode, parts, signal, onProviderExecutionStarted });
}

export function reserveClaudeCodePrompt(
  control: ClaudeCodeControlRuntime, core: ClaudeCodeSessionCore, operation: string, turn: AgentProviderStartTurnInput,
  message: ClaudeCodeUserMessage, writable: () => boolean,
) {
  const { observer, nativeSessionId, selection } = control;
  try {
    const connection = core.connection;
    const active = core.active;
    if (!connection || !active || operation !== 'prompt' || active.dispatched || active.turnId !== turn.turnId
      || core.input.sessionId !== control.sessionId || core.input.nativeSessionId !== nativeSessionId
      || core.input.cwd !== control.workingDirectory || !core.input.fresh || !claudeCodeOptionalId(active.promptUuid)
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(active.promptUuid)) {
      throw new ControlError('mismatch', 'send');
    }
    // Allow only the generated envelope around the exact caller text. No SDK steering, replay or synthetic content.
    const frame = snapshotControlData(message, AGENT_PROTOCOL_TURN_INPUT_CONTENT_BYTES_LIMIT + 1024);
    if (!isDeepStrictEqual(frame, {
      type: 'user', session_id: nativeSessionId, uuid: active.promptUuid, parent_tool_use_id: null,
      origin: { kind: 'human' }, message: { role: 'user', content: turn.parts },
    })) throw new ControlError('mismatch', 'send');
    const check = () => {
      if (!writable() || connection.input.closed || active.interrupted || active.ended || core.active !== active) {
        throw new ControlError('canceled', 'send');
      }
      if (core.state.sessionId !== nativeSessionId || core.connection !== connection) throw new ControlError('stale', 'send');
      // Later SDK requests can follow a natively approved ExitPlanMode. The observer
      // checks subsequent modes against that reply, not the original opening mode.
      if (active.dispatched) {
        const receipt = observer.receipt();
        if (receipt.send !== 'dispatched' || receipt.invalidation) throw new ControlError('stale', 'send');
        return;
      }
      const mode = selection.permissionMode ?? core.state.initialPermissionMode;
      if (claudeCodeModeConflict(selection, mode) || core.state.permissionMode !== mode
        || (turn.interactionMode === 'plan' && !core.modes.holds(active))) {
        throw new ControlError('mismatch', 'send', 'permissionMode');
      }
    };
    // The final reservation reruns this after the host's synchronous consent callback.
    control.guard(check);
    control.check();
    check();
    if (control.output) {
      if (!active.structuredOutput || active.outputSchema !== control.output.schema) throw new ControlError('mismatch', 'send');
      control.reserveSend(undefined, { turnId: active.turnId, output: control.output });
    } else control.reserveSend();
    return frame;
  } catch (error) {
    const state = observer.receipt();
    if (state.send === 'dispatched') observer.uncertain();
    else if (state.send === 'prepared' && state.cleanup === 'pending') {
      const code = error instanceof ControlError ? error.reason.code : 'unavailable';
      observer.refuse(controlReason(code, 'send'));
    }
    throw error;
  }
}

// ------------------------------------------------------------------------------------------------
//                Private prompt and message identities for a single controlled send
// ------------------------------------------------------------------------------------------------

/** Claude can stamp only the first block and report only the last prompt ID at settlement. */
export function createClaudeCodeReplyOwnership() {
  const batch = new Set<string>();
  const approvedMessages = new Set<string>();
  const foreignMessages = new Set<string>();
  const pendingForeign = new Set<string>();
  let streamOwner: 'approved' | 'foreign' | undefined;
  let foreignOverflow = false;

  function retain(ids: Set<string>, id: unknown) {
    if (typeof id !== 'string' || !id || ids.has(id)) return;
    if (id.length <= AGENT_PROTOCOL_ID_MAX_LENGTH && ids.size < AGENT_PROTOCOL_COLLECTION_MAX_LENGTH) ids.add(id);
    else if (ids === foreignMessages || ids === pendingForeign) foreignOverflow = true;
  }

  // An identified block and an anonymous result have different scopes. A new
  // approved block cannot close another prompt's still outstanding reply.
  const foreignActive = () => foreignOverflow || pendingForeign.size > 0 || streamOwner === 'foreign';

  return {
    merge(frame: NativeRecord) {
      retain(batch, frame.user_message_uuid);
      for (const id of nativeArray(frame.user_message_uuids)) retain(batch, id);
    },
    namesBatchMember(frame: NativeRecord) {
      const member = (id: unknown) => typeof id === 'string' && batch.has(id);
      return member(frame.user_message_uuid) || nativeArray(frame.user_message_uuids).some(member);
    },
    foreignActive,
    foreignStart(commandId: string) { retain(pendingForeign, commandId); },
    foreignReply(frame: NativeRecord, identity: 'match' | 'foreign' | 'missing') {
      if (identity === 'foreign') {
        // Claude reports the last prompt in a batch even on single-ID results.
        const last = nativeString(nativeArray(frame.user_message_uuids).at(-1)) ?? nativeString(frame.user_message_uuid);
        if (last) retain(pendingForeign, last);
        else foreignOverflow = true;
      }
      const stream = frame.type === 'stream_event';
      const event = nativeRecord(frame.event);
      const body = nativeRecord(stream ? event.message : frame.message);
      const ids = [nativeString(frame.api_message_id), nativeString(body.id)];
      const known = (messages: Set<string>) => ids.some(id => id && messages.has(id));
      // Prefer the message's own stamp to stream order. A conflicting foreign
      // identity always disqualifies a block, even after an approved echo.
      const continuation = stream && event.type !== 'message_start' && !ids.some(Boolean);
      const approved = identity === 'match' || known(approvedMessages);
      const excluded = identity === 'foreign' || known(foreignMessages)
        || (!approved && (continuation && streamOwner ? streamOwner === 'foreign' : foreignActive()));
      if (stream && event.type === 'message_stop') streamOwner = undefined;
      else if (stream && (event.type === 'message_start' || !streamOwner)) {
        streamOwner = excluded ? 'foreign' : approved ? 'approved' : undefined;
      }
      if (excluded || approved) {
        for (const id of ids) retain(excluded ? foreignMessages : approvedMessages, id);
      }
      return excluded;
    },
    independentResult(frame: NativeRecord) {
      const retire = (id: unknown) => typeof id === 'string' && pendingForeign.delete(id);
      retire(frame.user_message_uuid);
      for (const id of nativeArray(frame.user_message_uuids)) retire(id);
      if (streamOwner === 'foreign' && !pendingForeign.size) streamOwner = undefined;
    },
  };
}
