// ------------------------------------------------------------------------------------------------
//                publicTypes.ts - Public option shapes that need no Claude Agent SDK types to compile
// ------------------------------------------------------------------------------------------------
// The SDK's own types stay internal, so an application (or a test using ./testing) compiles without
// the peer installed. `import('@anthropic-ai/claude-agent-sdk')` satisfies ClaudeAgentSdkModule.

import type { HarnessProcess, startHarnessProcess } from '@agen-ai/provider-kit/node';

/** The operating system a process owner runs Claude Code on: starting it, and ending a started process's whole group (true once confirmed gone). */
export interface ClaudeCodeProcessHost {
  readonly start: typeof startHarnessProcess;
  readonly stop: (harness: HarnessProcess) => Promise<boolean>;
}

/** The Claude Agent SDK module, or a stand-in such as the scripted SDK from ./testing. */
export interface ClaudeAgentSdkModule {
  query(params: { prompt: AsyncIterable<never>; options: never }): unknown;
  startup?(params: { options: never }): Promise<unknown>;
}

/** One entry of the SDK's `mcpServers` option (stdio, SSE, HTTP or SDK server), passed through unchanged. */
export type ClaudeCodeMcpServerConfig = Readonly<Record<string, unknown>>;

/** Claude Code's native execution limits, passed only when the application sets them. */
export interface ClaudeCodeExecutionLimits {
  readonly maxTurns?: number;
  readonly maxBudgetUsd?: number;
  readonly taskBudget?: Readonly<{ total: number }>;
}
