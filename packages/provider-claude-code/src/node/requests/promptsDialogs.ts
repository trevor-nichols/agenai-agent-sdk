// ------------------------------------------------------------------------------------------------
//                promptsDialogs.ts - request_user_dialog prompts Claude Code asks the SDK host to render
// ------------------------------------------------------------------------------------------------
// Claude Code sends a dialog kind only when the host declared it, and its own host-side renderers answer
// two of the kinds its SDK lane carries. The provider declares and routes exactly those two, each as an
// elicitation with Claude's own choices and replies:
// - `refusal_fallback_prompt` ("Session paused"): "Switch to the fallback model" (`retry_fallback`) or
//   "Edit prompt and retry" (`edit_prompt`), Claude's labels when it cannot name the models; dismissing
//   it is Claude's Escape, `{ behavior: 'cancelled' }`.
// - `auto_mode_server_fallback` (Claude's own title, paragraphs and link): Enter continues (`continue`);
//   Escape and Ctrl+C interrupt (`interrupt`), so dismissing it answers `interrupt`, as Claude's notice does.
// Any other kind is never answered, and a dialog that ends without the user is not answered either:
// `null` makes the SDK write nothing, so Claude's own deadline or withdrawal settles it.

import { AGENT_PROTOCOL_TEXT_MAX_LENGTH, parseAgentRequestFieldId, type AgentRequest } from '@agen-ai/agent-protocol';

import type { ClaudeCodeDraft } from '../credentials.js';
import { claudeCodeError } from '../errors.js';
import { claudeCodeNonEmpty, claudeCodeProviderFitted } from '../fit.js';
import { nativeRecord, nativeString, nativeStrings, type ClaudeCodeOnUserDialog, type NativeRecord } from '../sdk/contracts.js';
import type { ClaudeCodeRequestBuilder } from './contracts.js';

type DialogRequest = Parameters<ClaudeCodeOnUserDialog>[0];
export type ClaudeCodeDialogReply = Awaited<ReturnType<ClaudeCodeOnUserDialog>>;

export const CLAUDE_CODE_DIALOG_KINDS = Object.freeze(['refusal_fallback_prompt', 'auto_mode_server_fallback'] as const);

const REFUSAL_TEXT = "Session paused\nThis model's safeguards flagged this message. This sometimes happens with safe, normal conversations.";

const kindMismatch = () => ({ refused: claudeCodeError('claude_code_resolution_kind_mismatch', 'This Claude Code request is an elicitation.', 'invalid_request') });

function refusalBuilder(payload: NativeRecord): ClaudeCodeRequestBuilder<ClaudeCodeDialogReply> {
  return (context) => {
    const { display } = context;
    const guidance = display.text(nativeString(payload.guidanceText), 'elicitation.description', 'fields[0].description');
    const fallbackModel = display.verbatim(nativeString(payload.fallbackModel));
    const originalModel = display.verbatim(nativeString(payload.originalModel));
    const request: ClaudeCodeDraft<AgentRequest> = {
      requestKind: 'elicitation', requestId: context.requestId, prompt: claudeCodeProviderFitted(REFUSAL_TEXT),
      fields: [{
        fieldId: parseAgentRequestFieldId('choice'), kind: 'single_select', label: claudeCodeProviderFitted('How to continue'), required: true,
        sensitivity: 'ordinary', allowOther: false, ...(guidance ? { description: guidance } : {}),
        options: [
          { value: 'retry_fallback', label: claudeCodeProviderFitted('Switch to the fallback model'), ...(fallbackModel ? { description: fallbackModel } : {}) },
          { value: 'edit_prompt', label: claudeCodeProviderFitted('Edit prompt and retry'), ...(originalModel ? { description: originalModel } : {}) },
        ],
      }],
    };
    return {
      request,
      before: [],
      reply(resolution) {
        if (resolution.requestKind !== 'elicitation') return kindMismatch();
        if (resolution.disposition === 'canceled') return { behavior: 'cancelled' };
        const answer = resolution.answers.find((candidate) => candidate.fieldId === 'choice');
        const value = answer?.kind === 'single_select' ? answer.value : undefined;
        if (value === 'retry_fallback' || value === 'edit_prompt') return { behavior: 'completed', result: value };
        return { refused: claudeCodeError('claude_code_dialog_choice_missing', 'Choose one of Claude Code\'s options.', 'invalid_request') };
      },
    };
  };
}

function noticeBuilder(payload: NativeRecord): ClaudeCodeRequestBuilder<ClaudeCodeDialogReply> {
  return (context) => {
    const { display } = context;
    const prompt = claudeCodeNonEmpty(display.compose([nativeString(payload.title), ...nativeStrings(payload.paragraphs), nativeString(payload.helpUrl)]
      .map((raw) => [{ raw, role: 'request.prompt' as const }]), '\n\n', AGENT_PROTOCOL_TEXT_MAX_LENGTH, 'prompt'));
    const request: ClaudeCodeDraft<AgentRequest> = {
      requestKind: 'elicitation', requestId: context.requestId,
      prompt: prompt || claudeCodeProviderFitted('Claude Code has a notice about auto mode.'),
      fields: [{
        fieldId: parseAgentRequestFieldId('continue'), kind: 'confirmation', label: claudeCodeProviderFitted('Auto mode notice'),
        confirmLabel: claudeCodeProviderFitted('Continue in auto mode'), required: true, sensitivity: 'ordinary',
      }],
    };
    return {
      request,
      before: [],
      reply(resolution) {
        if (resolution.requestKind !== 'elicitation') return kindMismatch();
        const answer = resolution.disposition === 'answered'
          ? resolution.answers.find((candidate) => candidate.fieldId === 'continue') : undefined;
        return { behavior: 'completed', result: answer?.kind === 'confirmation' && answer.confirmed ? 'continue' : 'interrupt' };
      },
    };
  };
}

/** The builder for a kind the provider declared, or undefined for any other kind (never answered). */
export function claudeCodeDialogBuilder(request: DialogRequest): ClaudeCodeRequestBuilder<ClaudeCodeDialogReply> | undefined {
  if (request.dialogKind === 'refusal_fallback_prompt') return refusalBuilder(nativeRecord(request.payload));
  if (request.dialogKind === 'auto_mode_server_fallback') return noticeBuilder(nativeRecord(request.payload));
  return undefined;
}

export function claudeCodeDialogUnanswered(): ClaudeCodeDialogReply {
  return null;
}
