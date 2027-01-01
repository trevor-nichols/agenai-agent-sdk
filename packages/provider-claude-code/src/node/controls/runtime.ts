// ------------------------------------------------------------------------------------------------
//                runtime.ts - Private authority and native reservation for one Claude Code opening
// ------------------------------------------------------------------------------------------------

import type { ControlExecution } from '@agen-ai/provider-kit/node';

import type { ClaudeCodeControlField, ClaudeCodeControlMenu, ClaudeCodeControlSelection } from '../../controlTypes.js';

export interface ClaudeCodeControlRuntime extends ControlExecution<ClaudeCodeControlSelection, ClaudeCodeControlField, 'claude_code'> {
  /** A fresh reservation. Only a native message can confirm the ID in a receipt. */
  readonly nativeSessionId: string;
  readonly workingDirectory: string;
  readonly menu: ClaudeCodeControlMenu;
  readonly executableVersion: string;
  readonly checkAccount: (account: unknown) => void;
  readonly guard: (check: () => void) => void;
}
