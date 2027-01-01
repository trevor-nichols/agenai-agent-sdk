// ------------------------------------------------------------------------------------------------
//                claude-code.ts - Review a Claude session while keeping host registrations private
// ------------------------------------------------------------------------------------------------

import { isDeepStrictEqual } from 'node:util';
import type { ClaudeCodeControlField, ClaudeCodeControlSelection } from '@agen-ai/provider-claude-code';
import {
  createClaudeCodeControlledProvider, type ClaudeCodeApprovedSources, type ClaudeCodeControlledProviderOptions,
} from '@agen-ai/provider-claude-code/node';
import { runApproved, type HostExample } from './host.js';

// Spread this into options only after the host has approved all three settings files by SHA-256,
// inline settings, local plugins, stdio servers and private directories. Bind their revision in
// readAuthority. A key-funded session must use settingSources: [].
export function signedInClaudeSources(approvedSources: Required<ClaudeCodeApprovedSources>) {
  return {
    credentials: 'harness-login', approvedSources,
    sourcePolicy: {
      settingSources: ['user', 'project', 'local'], strictMcpConfig: true, mcpServers: 'registered',
      plugins: 'registered', inlineSettings: 'registered', autoMemoryDirectory: 'registered', plansDirectory: 'registered',
    },
  } as const;
}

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
    // Discovery uses empty sources and strict, empty MCP. The menu describes the proposed session.
    if (!row?.supportedEffortLevels?.includes(effort) || !hasDefault || !menu.sourcePolicy
      || !isDeepStrictEqual(menu.sourcePolicy, input.options.sourcePolicy)) {
      throw new Error('Requested model, effort, permission mode or sources unavailable');
    }
    // Startup can confirm mode and effort. Active model evidence arrives during the turn.
    return {
      selection: { ...menu.sourcePolicy, model, effort, permissionMode: 'default' },
      requireBeforeInput: ['effort', 'permissionMode'],
    };
  });
}
