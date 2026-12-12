// ------------------------------------------------------------------------------------------------
//                queryOptions.ts - Pure builder of Claude Code's native query options (B3, M11-1, M11-6)
// ------------------------------------------------------------------------------------------------
// Every option not set here keeps Anthropic's default. `settingSources` is omitted so user, project and
// local settings, CLAUDE.md, rules, skills, agents and commands load as in the CLI.

import type { ClaudeCodeExecutionLimits, ClaudeCodeMcpServerConfig } from './publicTypes.js';
import type { ClaudeCodePromptCallbacks, ClaudeCodeQueryOptions } from './sdk/contracts.js';

export type ClaudeCodeSessionOpening =
  | Readonly<{ kind: 'create'; sessionId: string }>
  | Readonly<{ kind: 'resume'; sessionId: string }>
  | Readonly<{ kind: 'branch'; sourceSessionId: string; sessionId: string; resumeSessionAt: string }>;

export interface ClaudeCodeQueryOptionsInput {
  readonly cwd: string;
  readonly opening: ClaudeCodeSessionOpening;
  readonly env: Readonly<Record<string, string>>;
  readonly pathToClaudeCodeExecutable?: string;
  /** The selected mode is applied after startup (session/open.ts); only its documented launch companion is passed. */
  readonly allowBypassPermissions?: boolean;
  readonly model?: string;
  readonly effort?: string;
  readonly mcpServers?: Readonly<Record<string, ClaudeCodeMcpServerConfig>>;
  readonly executionLimits?: ClaudeCodeExecutionLimits;
  readonly outputSchema?: Readonly<Record<string, unknown>>;
  /** Absent for a read that sends no prompt, so Claude Code keeps its own defaults. */
  readonly prompts?: ClaudeCodePromptCallbacks;
  readonly stderr: (data: string) => void;
  readonly abortController: AbortController;
}

export function createClaudeCodeQueryOptions(input: ClaudeCodeQueryOptionsInput): ClaudeCodeQueryOptions {
  const opening = input.opening;
  const options: ClaudeCodeQueryOptions = {
    tools: { type: 'preset', preset: 'claude_code' },
    systemPrompt: { type: 'preset', preset: 'claude_code' },
    cwd: input.cwd,
    ...(input.prompts ? { canUseTool: input.prompts.canUseTool, onElicitation: input.prompts.onElicitation } : {}),
    forwardSubagentText: true,
    includePartialMessages: true,
    includeHookEvents: true,
    env: { ...input.env },
    stderr: input.stderr,
    abortController: input.abortController,
    ...(opening.kind === 'create' ? { sessionId: opening.sessionId } : {}),
    ...(opening.kind === 'resume' ? { resume: opening.sessionId } : {}),
    ...(opening.kind === 'branch' ? {
      resume: opening.sourceSessionId, forkSession: true, sessionId: opening.sessionId, resumeSessionAt: opening.resumeSessionAt,
    } : {}),
  };
  if (input.allowBypassPermissions === true) options.allowDangerouslySkipPermissions = true;
  if (input.prompts?.onUserDialog && input.prompts.supportedDialogKinds?.length) {
    options.onUserDialog = input.prompts.onUserDialog;
    options.supportedDialogKinds = [...input.prompts.supportedDialogKinds];
  }
  if (input.model !== undefined) options.model = input.model;
  if (input.effort !== undefined) options.effort = input.effort as ClaudeCodeQueryOptions['effort'];
  if (input.mcpServers && Object.keys(input.mcpServers).length > 0) options.mcpServers = { ...input.mcpServers } as ClaudeCodeQueryOptions['mcpServers'];
  if (input.outputSchema) options.outputFormat = { type: 'json_schema', schema: { ...input.outputSchema } };
  if (input.pathToClaudeCodeExecutable !== undefined) options.pathToClaudeCodeExecutable = input.pathToClaudeCodeExecutable;
  const limits = input.executionLimits;
  if (limits?.maxTurns !== undefined) options.maxTurns = limits.maxTurns;
  if (limits?.maxBudgetUsd !== undefined) options.maxBudgetUsd = limits.maxBudgetUsd;
  if (limits?.taskBudget !== undefined) options.taskBudget = { total: limits.taskBudget.total };
  return options;
}

/**
 * A launch's own copy of the application's MCP servers, taken as the launch begins: the SDK is handed it and the process's output is
 * masked by it, so a dictionary the application changes later changes neither. Plain objects and arrays are copied; anything else
 * (an SDK server's instance) is the application's own.
 */
export function claudeCodeLaunchServers<Servers extends Readonly<Record<string, ClaudeCodeMcpServerConfig>>>(servers: Servers): Servers {
  const copy = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(copy);
    if (value === null || typeof value !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) return value;
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, copy(entry)]));
  };
  return copy(servers) as Servers;
}
