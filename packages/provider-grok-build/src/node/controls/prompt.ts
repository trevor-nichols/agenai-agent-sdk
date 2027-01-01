// ------------------------------------------------------------------------------------------------
//                prompt.ts - One exact controlled task and the response belonging to that ACP request
// ------------------------------------------------------------------------------------------------

import { isDeepStrictEqual } from 'node:util';

import type { AcpRequestDispatchContext, AcpResponseReceived } from '@agen-ai/acp-transport/client';
import { AGENT_PROTOCOL_TURN_INPUT_CONTENT_BYTES_LIMIT, parseAgentTurnInputContent } from '@agen-ai/agent-protocol';
import type { AgentProviderStartTurnInput } from '@agen-ai/agent-runtime';
import { ControlError, controlReason, type ProviderRunTurnContext } from '@agen-ai/provider-kit';
import { snapshotControlData } from '@agen-ai/provider-kit/node';

import { isGrokBuildControlIdentifier, isGrokBuildControlModel } from '../../controlTypes.js';
import { grokBuildPromptModelSource, grokBuildPromptSource, grokBuildPromptUsageSource, readGrokBuildPromptUsage } from '../../promptUsage.js';
import { grokBuildPromptIdentity, recordGrokBuildValue as record } from '../nativeShape.js';
import type { GrokBuildSessionTurnReservation } from '../sessionContracts.js';
import type { GrokBuildControlRuntime } from './runtime.js';

type Params = Parameters<GrokBuildSessionTurnReservation['prompt']>[0];

/** Capture before the caller can mutate a deferred turn. Never spread the caller into a trusted session context. */
export function captureGrokBuildTurn(turn: AgentProviderStartTurnInput): AgentProviderStartTurnInput {
  const { turnId, interactionMode, signal, onProviderExecutionStarted, deadlineAt, summary, output } = turn;
  if (interactionMode !== 'default' || output !== undefined) throw new ControlError('unsupported', 'send');
  const { parts } = parseAgentTurnInputContent({ parts: snapshotControlData(turn.parts, AGENT_PROTOCOL_TURN_INPUT_CONTENT_BYTES_LIMIT) });
  if (parts.some(part => part.type !== 'text')) throw new ControlError('unsupported', 'send');
  return Object.freeze({
    turnId, interactionMode, parts: snapshotControlData(parts, AGENT_PROTOCOL_TURN_INPUT_CONTENT_BYTES_LIMIT),
    signal, onProviderExecutionStarted, deadlineAt, summary,
  });
}

export function failGrokBuildPrompt(control: GrokBuildControlRuntime | undefined, error: unknown): void {
  const observer = control?.execution?.observer;
  if (!observer) return;
  const receipt = observer.receipt();
  if (receipt.send === 'prepared') {
    observer.refuse(controlReason(error instanceof ControlError ? error.reason.code : 'unavailable', 'send'));
  } else if (receipt.send === 'dispatched') observer.uncertain();
}

function matchesResponse(
  result: Readonly<Record<string, unknown>>, header: Readonly<Record<string, unknown>>, sessionId: string, turnId: string,
): boolean {
  const prompt = grokBuildPromptIdentity(result);
  if (prompt.conflict || (prompt.id !== undefined && prompt.id !== turnId)) return false;
  // Native response fields, when present, require an actual ID. The optional
  // snake-case alias follows the same null handling as notification claims.
  return [result, header].every(value =>
    (!Object.hasOwn(value, 'sessionId') || value.sessionId === sessionId)
    && (!Object.hasOwn(value, 'requestId') || value.requestId === turnId)
    && (!Object.hasOwn(value, 'promptId') || value.promptId === turnId));
}

/** The ACP client gives this closure exactly the validated response for its own JSON-RPC ID. */
export function createGrokBuildPromptControl(
  control: GrokBuildControlRuntime, command: ProviderRunTurnContext, lease: GrokBuildSessionTurnReservation,
  params: Params, signal: AbortSignal,
) {
  const { execution, nativeSessionId, pairs } = control;
  if (!execution || !control.canClose() || control.sent() || lease.resumed || lease.control !== control
    || execution.sessionId !== command.sessionId || !nativeSessionId
    || (control.assignment ? execution.selection.sessionIdentity !== 'provider-assigned' : execution.selection.reservationId !== nativeSessionId)
    || command.providerConversationId !== nativeSessionId || lease.providerThreadId !== nativeSessionId
    || lease.workspaceRoot !== control.workingDirectory || command.workingDirectory !== control.workingDirectory
    || command.interactionMode !== 'default' || command.output !== undefined) throw new ControlError('mismatch', 'send');
  const { observer } = execution;
  const turnId = 'agenai-turn-' + command.turnId;
  const text = command.parts.map(part => {
    if (part.type !== 'text') throw new ControlError('unsupported', 'send');
    return part.text;
  }).join('\n');
  if (!text || turnId.length > 128 || !isGrokBuildControlIdentifier(turnId) || !control.safe(turnId)) {
    throw new ControlError('invalid', 'send');
  }
  const expected = {
    sessionId: nativeSessionId, prompt: [{ type: 'text', text }], _meta: { promptId: turnId, requestId: turnId },
  };
  const deadline = command.deadlineAt === undefined ? execution.expiresAtMs : Math.min(Date.parse(command.deadlineAt), execution.expiresAtMs);
  let requestId: string | undefined;
  let observed = false;

  function check(answer = false) {
    if (signal.aborted || command.signal?.aborted) throw new ControlError('canceled', 'send');
    if (!Number.isFinite(deadline) || Date.now() >= deadline) throw new ControlError('expired', 'send');
    const receipt = observer.receipt();
    if (!control.canClose() || control.sent() !== answer || receipt.ids.sessionId !== nativeSessionId) {
      throw new ControlError('stale', 'send');
    }
    if (answer && (observed || receipt.send !== 'dispatched' || receipt.canceled || receipt.invalidation
      || receipt.ids.requestId !== requestId || receipt.ids.turnId !== turnId)) throw new ControlError('stale', 'send');
    if (!control.safe(turnId) || (requestId !== undefined && !control.safe(requestId))) throw new ControlError('denied', 'send');
    if (!isDeepStrictEqual(params, expected)) throw new ControlError('mismatch', 'send');
    lease.environment.assertCurrent(signal);
  }

  return {
    async prepare() {
      check();
      control.check();
      await pairs.verifyIdle(signal);
      check();
      pairs.check();
    },
    onRequestDispatch(context: AcpRequestDispatchContext) {
      const id = context.requestId;
      if (requestId || typeof id !== 'string' || !/^agenai-grok-[1-9][0-9]{0,15}$/u.test(id)
        || !Number.isSafeInteger(Number(id.slice('agenai-grok-'.length))) || !control.safe(id)) throw new ControlError('invalid', 'send');
      requestId = id;
    },
    beforeWrite(context: AcpRequestDispatchContext) {
      if (!requestId || context.requestId !== requestId) throw new ControlError('mismatch', 'send');
      // Host consent callbacks can close the session or change observations. Fence them again in the reservation.
      const verify = () => {
        check();
        pairs.check();
      };
      verify();
      command.onProviderExecutionStarted?.();
      // The same launch guards later request answers. Only this initial write may reserve the prompt.
      control.guard(() => control.sent() ? check(true) : verify());
      control.check();
      verify();
      execution.reserveSend();
      control.dispatched();
      observer.bind({ requestId });
      observer.bind({ turnId });
    },
    received(response: AcpResponseReceived): boolean {
      const receipt = observer.receipt();
      if (receipt.cleanup === 'confirmed' || receipt.send === 'refused') return false;
      if (observed) {
        observer.invalidate(controlReason('ambiguous', 'observe'));
        return false;
      }
      observed = true;
      if (!control.sent() || !requestId || receipt.ids.requestId !== requestId || receipt.ids.turnId !== turnId) {
        throw new ControlError('mismatch', 'observe');
      }
      if (response.kind === 'error') return true;
      const result = response.result;
      if (!result || typeof result !== 'object' || Array.isArray(result)) {
        observer.invalidate(controlReason('incomplete', 'observe'));
        return false;
      }
      const { _meta: meta, stopReason } = result;
      const header = record(meta);
      if (!matchesResponse(result, header, nativeSessionId, turnId)) {
        observer.invalidate(controlReason('mismatch', 'observe'));
        return false;
      }
      // Grok captures GetCurrentModel from the session sampling config when it accepts the prompt.
      // Picker IDs, resolved display names and child-inclusive usage rows have different meanings.
      if (Object.hasOwn(header, 'modelId')) {
        const id = header.modelId;
        const expected = receipt.fields.find(field => field.field === 'samplingModel')?.selected;
        const safe = isGrokBuildControlModel(id) && control.safe(id);
        if (safe) observer.reported('samplingModel', grokBuildPromptModelSource, id);
        else observer.conflict('samplingModel', grokBuildPromptModelSource);
        if (!safe || id !== expected) observer.invalidate(controlReason('mismatch', 'observe', 'samplingModel'));
      }
      if (typeof stopReason !== 'string' || !['end_turn', 'cancelled', 'max_tokens', 'max_turn_requests', 'refusal'].includes(stopReason)) {
        observer.conflict('promptResult', grokBuildPromptSource);
        observer.invalidate(controlReason('unsupported', 'observe', 'promptResult'));
      } else observer.reported('promptResult', grokBuildPromptSource, stopReason);
      const usage = readGrokBuildPromptUsage(meta, control.safe);
      observer.reported('promptUsage', grokBuildPromptUsageSource, usage);
      if (usage.kind === 'invalid') observer.invalidate(controlReason('mismatch', 'observe', 'promptUsage'));
      return true;
    },
  };
}
