// ------------------------------------------------------------------------------------------------
//                index.ts - Node entry of the Claude Code provider - Dependencies: runtime, kit, SDK types
// ------------------------------------------------------------------------------------------------

export { createClaudeCodeProviderDriver } from './driver.js';
export type { ClaudeAgentSdkModule, ClaudeCodeExecutionLimits, ClaudeCodeMcpServerConfig, ClaudeCodeProviderOptions } from './options.js';
export type { ClaudeCodeDiagnostic } from './diagnostics.js';
export type { ClaudeCodeCredentials } from './environment.js';
export { CLAUDE_AGENT_SDK_RECORDED_RELEASE, CLAUDE_CODE_RECORDED_RELEASE } from '../recordedReleases.js';
