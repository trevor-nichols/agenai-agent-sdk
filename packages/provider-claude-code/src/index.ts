// ------------------------------------------------------------------------------------------------
//                index.ts - Claude Code provider identity, capabilities and description - Dependencies: Agent Protocol
// ------------------------------------------------------------------------------------------------
// Static values only: the root reaches no Node built-in, credential code or Claude Agent SDK module.

export { CLAUDE_CODE_CONFIGURATION_FIELDS, CLAUDE_CODE_DEFAULT_OPTION_ID, CLAUDE_CODE_PROVIDER_KEY } from './identity.js';
export { createClaudeCodeCapabilities, type CreateClaudeCodeCapabilitiesInput } from './capabilities.js';
export { CLAUDE_CODE_PROVIDER_DESCRIPTION, type ClaudeCodeProviderDescription } from './description.js';
export type {
  ClaudeCodeControlField, ClaudeCodeControlMenu, ClaudeCodeControlModel, ClaudeCodeControlReceipt,
  ClaudeCodeControlSandbox, ClaudeCodeControlSelection, ClaudeCodeControlSourcePolicy, ClaudeCodeControlThinking, ClaudeCodeSettingSource,
} from './controlTypes.js';
export { parseClaudeCodeControlReceipt } from './controlReceipt.js';
