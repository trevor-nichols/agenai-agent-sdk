// ------------------------------------------------------------------------------------------------
//                codex.ts - Require workspace writes with user-reviewed requests before sending
// ------------------------------------------------------------------------------------------------

import type { CodexControlField, CodexControlSelection } from '@agen-ai/provider-codex';
import { createCodexControlledProvider, type CodexControlledProviderOptions } from '@agen-ai/provider-codex/node';
import { runApproved, type HostExample } from './host.js';

const flags = ['shellTool', 'viewImage', 'imageGeneration'] as const;
const preferences = ['summary', 'verbosity', 'webSearch', ...flags, 'updatePlan', 'requestUserInput'] as const;

export function runCodexExample(input: HostExample<'codex', CodexControlSelection, CodexControlField> & {
  options: Omit<CodexControlledProviderOptions, 'version' | 'readApproval'>;
  model: string;
  reasoningEffort: string;
  /**
   * Request only the desired preferences, for example { summary: 'concise', verbosity: 'medium', viewImage: false }.
   * For positive summary, verbosity or shell support, supply options.readModelCatalog with a current
   * private snapshot from the same authorized `codex debug models` environment. Bind its revision
   * to readAuthority. Omitted preferences keep their native behavior.
   */
  preferences?: Pick<CodexControlSelection, typeof preferences[number]>;
}) {
  const requested = { ...input.preferences };
  return runApproved(input, readApproval => createCodexControlledProvider({ ...input.options, version: 1, readApproval }), menu => {
    const { model, reasoningEffort } = input;
    const row = menu.models.find(item => item.model === model);
    if (!row?.supportedReasoningEfforts.includes(reasoningEffort) || !menu.sandboxModes.includes('workspace-write')
      || !menu.approvalPolicies.includes('on-request') || !menu.approvalsReviewers.includes('user')) {
      throw new Error('Requested Codex controls unavailable');
    }
    // This example uses Default mode. Plan has a different checklist and question menu.
    const offered = { ...row.preferences, ...menu.tools?.default, webSearch: menu.webSearchModes };
    for (const key of Object.keys(requested)) {
      const field = preferences.find(name => name === key);
      if (!field || !offered[field]?.some(value => value === requested[field])) {
        throw new Error('Requested Codex preference unavailable');
      }
    }
    // Confirm selected feature flags on the root thread. This cannot prove tool exposure or use.
    // Effort and summary travel with input. Other preferences have no pre-input confirmation.
    const required = flags.filter(field => requested[field] !== undefined);
    return {
      selection: {
        ...requested, model, reasoningEffort, access: { kind: 'sandbox', mode: 'workspace-write' },
        approvalPolicy: 'on-request', approvalsReviewer: 'user',
      } satisfies CodexControlSelection,
      requireBeforeInput: ['model', 'access', 'approvalPolicy', 'approvalsReviewer', ...required],
    };
  }, { catalogWorkingDirectory: input.workingDirectory });
}
