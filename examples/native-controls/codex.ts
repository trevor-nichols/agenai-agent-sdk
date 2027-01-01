// ------------------------------------------------------------------------------------------------
//                codex.ts - Require workspace writes with user-reviewed requests before sending
// ------------------------------------------------------------------------------------------------

import type { CodexControlField, CodexControlSelection } from '@agen-ai/provider-codex';
import { createCodexControlledProvider, type CodexControlledProviderOptions } from '@agen-ai/provider-codex/node';
import { runApproved, type HostExample } from './host.js';

export function runCodexExample(input: HostExample<'codex', CodexControlSelection, CodexControlField> & {
  options: Omit<CodexControlledProviderOptions, 'version' | 'readApproval'>;
  model: string;
  reasoningEffort: string;
}) {
  return runApproved(input, readApproval => createCodexControlledProvider({ ...input.options, version: 1, readApproval }), menu => {
    const { model, reasoningEffort } = input;
    const row = menu.models.find(item => item.model === model);
    if (!row?.supportedReasoningEfforts.includes(reasoningEffort) || !menu.sandboxModes.includes('workspace-write')
      || !menu.approvalPolicies.includes('on-request') || !menu.approvalsReviewers.includes('user')) {
      throw new Error('Requested Codex controls unavailable');
    }
    // The selected turn effort is delivered with input. It cannot be required at opening.
    return {
      selection: {
        model, reasoningEffort, access: { kind: 'sandbox', mode: 'workspace-write' },
        approvalPolicy: 'on-request', approvalsReviewer: 'user',
      } satisfies CodexControlSelection,
      requireBeforeInput: ['model', 'access', 'approvalPolicy', 'approvalsReviewer'],
    };
  }, { catalogWorkingDirectory: input.workingDirectory });
}
