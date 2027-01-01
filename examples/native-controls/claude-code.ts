// ------------------------------------------------------------------------------------------------
//                claude-code.ts - Inspect the same source policy at discovery and session start
// ------------------------------------------------------------------------------------------------

import type { ClaudeCodeControlField, ClaudeCodeControlSelection } from '@agen-ai/provider-claude-code';
import { createClaudeCodeControlledProvider, type ClaudeCodeControlledProviderOptions } from '@agen-ai/provider-claude-code/node';
import { runApproved, type HostExample } from './host.js';

export function runClaudeCodeExample(input: HostExample<'claude_code', ClaudeCodeControlSelection, ClaudeCodeControlField> & {
  options: Omit<ClaudeCodeControlledProviderOptions, 'version' | 'readApproval'>;
  model: string;
  effort: string;
}) {
  return runApproved(input, readApproval => createClaudeCodeControlledProvider({
    ...input.options, version: 1, readApproval,
  }), menu => {
    const { model, effort } = input;
    const row = menu.models.find(item => item.value === model);
    // The native selector can be "manual" while the applied permission mode is "default".
    const hasDefault = menu.permissionModes.some(value => value === 'default' || value === 'manual');
    if (!row?.supportedEffortLevels?.includes(effort) || !hasDefault || !menu.sourcePolicy) {
      throw new Error('Requested model, effort, permission mode or sources unavailable');
    }
    // Startup can confirm mode and effort. Active model evidence arrives during the turn.
    return {
      selection: { ...menu.sourcePolicy, model, effort, permissionMode: 'default' },
      requireBeforeInput: ['effort', 'permissionMode'],
    };
  });
}
