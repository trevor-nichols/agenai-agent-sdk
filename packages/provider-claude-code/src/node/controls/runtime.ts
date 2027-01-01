// ------------------------------------------------------------------------------------------------
//                runtime.ts - Private authority and native reservation for one Claude Code opening
// ------------------------------------------------------------------------------------------------

import type { AgentStructuredOutputRequest } from '@agen-ai/agent-protocol';
import type { ControlExecution } from '@agen-ai/provider-kit/node';

import type { ClaudeCodeControlField, ClaudeCodeControlMenu, ClaudeCodeControlSelection } from '../../controlTypes.js';
import type { ClaudeCodeApprovedSources } from './registrationTypes.js';

export interface ClaudeCodeControlRuntime extends ControlExecution<ClaudeCodeControlSelection, ClaudeCodeControlField, 'claude_code'> {
  /** A fresh reservation. Only a native message can confirm the ID in a receipt. */
  readonly nativeSessionId: string;
  readonly workingDirectory: string;
  /** The kit's immutable, private request, bound only when the fresh query opens. */
  readonly output?: AgentStructuredOutputRequest;
  readonly approvedSources?: ClaudeCodeApprovedSources;
  readonly matchesLayer?: (source: string, value: unknown) => boolean;
  readonly menu: ClaudeCodeControlMenu;
  readonly executableVersion: string;
  readonly checkAccount: (account: unknown) => void;
  readonly guard: (check: () => void) => void;
}
