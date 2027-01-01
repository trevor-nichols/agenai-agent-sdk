// ------------------------------------------------------------------------------------------------
//                prompts.ts - canUseTool, onElicitation and onUserDialog, bound to the session's request bridge
// ------------------------------------------------------------------------------------------------
// The SDK calls these for every prompt Claude decides to ask (after its hooks, deny and ask rules,
// permission mode and allow rules). Each prompt becomes a request through the bridge, published as
// Claude sent it. The provider returns null only for a dialog it must not answer: a kind it did not
// declare, or one that ends without the user (the SDK then writes nothing and Claude settles it).

import { controlReason } from '@agen-ai/provider-kit';

import type { ClaudeCodeControlRuntime } from '../controls/runtime.js';
import { claudeCodeApprovalBuilder, claudeCodeApprovalCancel } from '../requests/approvals.js';
import type { ClaudeCodeRequestBridge } from '../requests/bridge.js';
import { claudeCodeElicitationBuilder, claudeCodeElicitationDecline } from '../requests/elicitation.js';
import { claudeCodePlanBuilder } from '../requests/plan.js';
import {
  CLAUDE_CODE_DIALOG_KINDS, claudeCodeDialogBuilder, claudeCodeDialogUnanswered, type ClaudeCodeDialogReply,
} from '../requests/promptsDialogs.js';
import { claudeCodeQuestionsBuilder } from '../requests/questions.js';
import type {
  ClaudeCodeCanUseTool, ClaudeCodeOnElicitation, ClaudeCodeOnUserDialog, ClaudeCodePermissionResult, ClaudeCodePromptCallbacks,
} from '../sdk/contracts.js';

export function createClaudeCodePromptCallbacks(input: {
  readonly bridge: ClaudeCodeRequestBridge;
  readonly control?: Pick<ClaudeCodeControlRuntime, 'selection' | 'observer'>;
  readonly run: <T>(operation: () => T) => T;
  readonly sessionId: () => string;
}): ClaudeCodePromptCallbacks {
  let dialogs = 0;
  // Keep every callback on the normal request bridge. Record contradictory
  // permission activity before publication so the reply guard can refuse grants.
  // Claude's independent user dialogs do not imply a permission request.
  function permissionRequested() {
    const { control } = input;
    if (control?.selection.permissionPrompts !== 'none') return;
    const receipt = control.observer.receipt();
    if (receipt.cleanup === 'pending' && (receipt.send === 'prepared' || receipt.send === 'dispatched')) {
      control.observer.invalidate(controlReason('mismatch', 'observe', 'permissionPrompts'));
    }
  }
  const canUseTool: ClaudeCodeCanUseTool = (toolName, toolInput, options) => input.run(() => {
    permissionRequested();
    const { signal, ...visible } = options;
    return input.bridge.enter<ClaudeCodePermissionResult>({
      primaryActivity: !options.agentID,
      nativeRequestId: options.requestId ?? options.toolUseID,
      toolUseId: options.toolUseID,
      ...(options.agentID ? { agentId: options.agentID } : {}),
      signal,
      builder: toolName === 'AskUserQuestion' ? claudeCodeQuestionsBuilder(toolInput)
        : toolName === 'ExitPlanMode' ? claudeCodePlanBuilder({ input: toolInput, options: visible, sessionId: input.sessionId() })
          : claudeCodeApprovalBuilder({ toolName, input: toolInput, options: visible }),
      cancelReply: claudeCodeApprovalCancel,
    });
  });
  const onElicitation: ClaudeCodeOnElicitation = (request, options) => input.run(() => {
    permissionRequested();
    return input.bridge.enter({
      primaryActivity: false,
      nativeRequestId: options.requestId,
      signal: options.signal,
      builder: claudeCodeElicitationBuilder(request),
      cancelReply: claudeCodeElicitationDecline,
    });
  });
  const onUserDialog: ClaudeCodeOnUserDialog = (request, options) => input.run(() => {
    const builder = claudeCodeDialogBuilder(request);
    if (!builder) return Promise.resolve(claudeCodeDialogUnanswered());
    dialogs += 1;
    const requestId: string | undefined = options.requestId;
    return input.bridge.enter<ClaudeCodeDialogReply>({
      primaryActivity: request.dialogKind === 'refusal_fallback_prompt',
      nativeRequestId: requestId ?? `user-dialog:${dialogs}`,
      ...(typeof request.toolUseID === 'string' ? { toolUseId: request.toolUseID } : {}),
      signal: options.signal,
      builder,
      cancelReply: claudeCodeDialogUnanswered,
    });
  });
  return Object.freeze({ canUseTool, onElicitation, onUserDialog, supportedDialogKinds: CLAUDE_CODE_DIALOG_KINDS });
}
