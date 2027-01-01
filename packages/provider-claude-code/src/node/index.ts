// ------------------------------------------------------------------------------------------------
//                index.ts - Node entry of the Claude Code provider - Dependencies: runtime, kit
// ------------------------------------------------------------------------------------------------

import type { AgentProviderDriver } from '@agen-ai/agent-runtime';

import { buildClaudeCodeProviderDriver } from './driver.js';
import type { ClaudeCodeProviderOptions } from './options.js';

// Keep the driver's private discovery ports and their SDK types outside the public declaration graph.
export function createClaudeCodeProviderDriver(options: ClaudeCodeProviderOptions = {}): AgentProviderDriver {
  return buildClaudeCodeProviderDriver(options);
}

export type { ClaudeCodeApprovedSettings, ClaudeCodeApprovedSources } from './controls/registrationTypes.js';
export { createClaudeCodeControlledProvider, type ClaudeCodeControlledProvider, type ClaudeCodeControlledProviderOptions } from './controls/index.js';
export type { ClaudeAgentSdkModule, ClaudeCodeExecutionLimits, ClaudeCodeMcpServerConfig, ClaudeCodeProviderOptions } from './options.js';
export type { ClaudeCodeDiagnostic } from './diagnostics.js';
export type { ClaudeCodeCredentials } from './environment.js';
export { CLAUDE_AGENT_SDK_RECORDED_RELEASE, CLAUDE_CODE_RECORDED_RELEASE } from '../recordedReleases.js';
