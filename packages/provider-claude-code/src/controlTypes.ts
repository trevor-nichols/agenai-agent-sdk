// ------------------------------------------------------------------------------------------------
//                controlTypes.ts - One explicitly approved Claude Code session and its first prompt
// ------------------------------------------------------------------------------------------------

import type { ControlReceipt, ControlReceiptObserver } from '@agen-ai/provider-kit';

/** Claude Code's native execution limits, passed only when the application sets them. */
export interface ClaudeCodeExecutionLimits {
  readonly maxTurns?: number;
  readonly maxBudgetUsd?: number;
  readonly taskBudget?: Readonly<{ total: number }>;
}

export type ClaudeCodeSettingSource = 'user' | 'project' | 'local';

/** Registrations are bound to the host's private authority revision. Portable evidence
 * records only which approved inputs were requested for the fresh session. */
export interface ClaudeCodeControlSourcePolicy {
  readonly settingSources: readonly ClaudeCodeSettingSource[];
  readonly strictMcpConfig: true;
  readonly mcpServers: 'empty' | 'registered';
  readonly settingsDelivery?: 'argv' | 'initialize';
  readonly mcpServersDelivery?: 'argv' | 'initialize';
  readonly plugins?: 'registered';
  readonly inlineSettings?: 'registered';
  readonly autoMemoryDirectory?: 'registered';
  readonly plansDirectory?: 'registered';
}

export function isClaudeCodeSettingSources(value: unknown): value is readonly ClaudeCodeSettingSource[] {
  return Array.isArray(value) && value.length <= 3 && new Set(value).size === value.length
    && Array.from(value).every(source => source === 'user' || source === 'project' || source === 'local');
}

export type ClaudeCodeControlThinking =
  | Readonly<{ type: 'adaptive'; display?: 'summarized' | 'omitted' }>
  | Readonly<{ type: 'enabled'; budgetTokens: number; display?: 'summarized' | 'omitted' }>
  | Readonly<{ type: 'disabled' }>;

/** Require the native command sandbox without automatic approval or an unsandboxed fallback. */
export type ClaudeCodeControlSandbox = Readonly<{
  enabled: true;
  failIfUnavailable: true;
  allowUnsandboxedCommands: false;
  autoAllowBashIfSandboxed: false;
}>;

export interface ClaudeCodeControlSelection extends ClaudeCodeControlSourcePolicy {
  readonly model: string;
  readonly effort?: string;
  /** The applied name, including "default" when the CLI offers "manual". */
  readonly permissionMode?: string;
  /** Built-in inventory. An empty list explicitly requests no built-ins. */
  readonly tools?: 'preset' | readonly string[];
  /** Reviewed deny rules, including the scoped Agent(fork) and MCP patterns. */
  readonly disallowedTools?: readonly string[];
  /** Native pre-approvals. Each named tool grants permission independently of inventory selection. */
  readonly allowedTools?: readonly string[];
  readonly persistSession?: boolean;
  readonly autoMemoryEnabled?: boolean;
  readonly compaction?: 'auto' | 'manual' | 'disabled';
  /** Native token window, at least 100,000. Use only with automatic compaction. */
  readonly autoCompactWindow?: number;
  /** Native integer percentage from 1 to 100, mutually exclusive with the token window. */
  readonly autoCompactPercent?: number;
  readonly permissionPrompts?: 'host' | 'none';
  readonly restricted?: true;
  readonly sandbox?: ClaudeCodeControlSandbox;
  readonly executionLimits?: ClaudeCodeExecutionLimits;
  readonly thinking?: ClaudeCodeControlThinking;
  readonly fastMode?: boolean;
}

const session = Object.freeze({ scope: 'session', earliest: 'unavailable' } as const);
const startup = Object.freeze({ scope: 'session', earliest: 'before_input' } as const);
const running = Object.freeze({ scope: 'session', earliest: 'during_run' } as const);
const turn = Object.freeze({ scope: 'turn', earliest: 'during_run' } as const);

export const claudeCodeControlFields = Object.freeze({
  model: running, effort: startup, permissionMode: startup, tools: session,
  disallowedTools: startup, allowedTools: startup, settingSources: session, strictMcpConfig: session,
  mcpServers: session, plugins: session, inlineSettings: session, autoMemoryDirectory: session, plansDirectory: session,
  settingsDelivery: session, mcpServersDelivery: session,
  persistSession: session, autoMemoryEnabled: session, compaction: session,
  executionLimits: session, thinking: session, fastMode: session,
  autoCompactWindow: startup, autoCompactPercent: session, permissionPrompts: session, restricted: session, sandbox: session,
} satisfies Record<keyof ClaudeCodeControlSelection, object>);

export function claudeCodeNeedsPermissionMode(choice: Partial<ClaudeCodeControlSelection>): boolean {
  return choice.permissionMode !== undefined || choice.permissionPrompts === 'none'
    || choice.restricted === true || choice.sandbox !== undefined;
}

/** Inherited and explicitly selected native modes must satisfy the same launch restrictions. */
export function claudeCodeModeConflict(choice: Partial<ClaudeCodeControlSelection>, mode: unknown): boolean {
  return (mode === 'plan' && choice.permissionPrompts === 'none')
    || (mode === 'bypassPermissions' && (choice.restricted === true || choice.sandbox !== undefined));
}

/** Shared by preparation and replay after individual fields have passed their schema checks. */
export function claudeCodeSelectionConflict(
  choice: Partial<ClaudeCodeControlSelection>,
): keyof ClaudeCodeControlSelection | undefined {
  const { tools, allowedTools, disallowedTools } = choice;
  const excluded = (name: string) => disallowedTools?.includes(name)
    || (tools !== undefined && tools !== 'preset' && !tools.includes(name));
  if (choice.permissionMode === 'plan' && ['EnterPlanMode', 'ExitPlanMode'].some(excluded)) return 'tools';
  if (allowedTools?.some(excluded)) return 'allowedTools';
  if (choice.mcpServersDelivery && choice.mcpServers !== 'registered') return 'mcpServersDelivery';
  if (choice.settingsDelivery && !choice.inlineSettings && !choice.autoMemoryDirectory && !choice.plansDirectory
    && choice.autoMemoryEnabled === undefined && !choice.compaction && choice.fastMode === undefined
    && !choice.sandbox) return 'settingsDelivery';
  // A lower native cap is valid readback evidence even though it is not a valid requested window.
  if (choice.autoCompactWindow !== undefined && (choice.autoCompactWindow < 100_000
    || choice.compaction !== 'auto' || choice.autoCompactPercent !== undefined)) {
    return 'autoCompactWindow';
  }
  if (choice.autoCompactPercent !== undefined && choice.compaction !== 'auto') return 'autoCompactPercent';
  if (claudeCodeModeConflict(choice, choice.permissionMode)) {
    if (choice.permissionMode === 'plan') return 'permissionPrompts';
    return choice.restricted ? 'restricted' : 'sandbox';
  }
  if (choice.permissionPrompts === 'none' && ['EnterPlanMode', 'ExitPlanMode', 'AskUserQuestion'].some(tool =>
    (choice.tools !== 'preset' && choice.tools?.includes(tool)) || choice.allowedTools?.includes(tool))) {
    return 'permissionPrompts';
  }
  if (choice.restricted && (choice.settingSources?.length !== 0 || choice.mcpServers !== 'empty'
    || choice.inlineSettings || choice.plugins || choice.autoMemoryDirectory || choice.plansDirectory
    || choice.tools === 'preset' || choice.tools?.length || choice.allowedTools?.length)) {
    return 'restricted';
  }
  if (choice.sandbox && (choice.inlineSettings || choice.plugins || choice.mcpServers === 'registered')) return 'sandbox';
  return undefined;
}

export const claudeCodeObservationFields = Object.freeze({
  hooks: startup, permissionRules: startup, hooksApplied: startup, pluginsApplied: startup, autoCompactEnabled: startup, autoCompactThreshold: startup,
  settingsApplied: startup, mcpServersApplied: startup,
  sandboxEnabled: startup, sandboxReady: startup,
  activeModel: turn, currentMode: running, nextMessageEffort: running, toolInventory: running, mcpStatus: running, fastModeState: startup,
  terminalReason: turn, terminalSubtype: turn,
});

export type ClaudeCodeControlField = keyof ClaudeCodeControlSelection | keyof typeof claudeCodeObservationFields;
export type ClaudeCodeControlReceipt = ControlReceipt<'claude_code', ClaudeCodeControlField>;
export type ClaudeCodeControlObserver = ControlReceiptObserver<'claude_code', ClaudeCodeControlField>;

export interface ClaudeCodeControlModel {
  readonly value: string;
  readonly displayName: string;
  readonly resolvedModel?: string;
  readonly supportsEffort?: boolean;
  readonly supportedEffortLevels?: readonly string[];
  readonly supportsAdaptiveThinking?: boolean;
  readonly supportsThinkingOff?: boolean;
  readonly supportsFastMode?: boolean;
  readonly supportsAutoMode?: boolean;
}

export interface ClaudeCodeControlMenu {
  readonly version: 1;
  /** SDK rule vocabulary, independent of which tools the running harness makes available. */
  readonly toolRules?: Readonly<{ allowedTools: readonly string[]; disallowedTools: readonly string[] }>;
  /** Fresh query UUID for a host to reserve in its own storage before approving.
   * The reservation alone does not establish that Claude created a session. */
  readonly reservationId?: string;
  readonly launchOptions?: Readonly<{ restricted: boolean; permissionPrompts: boolean; structuredOutput: boolean }>;
  readonly models: readonly ClaudeCodeControlModel[];
  readonly permissionModes: readonly string[];
  readonly sourcePolicy?: ClaudeCodeControlSourcePolicy;
  readonly fields: typeof claudeCodeControlFields;
  readonly exclusions: readonly Readonly<{
    field: ClaudeCodeControlField;
    reason: 'unknown' | 'unsupported' | 'denied' | 'incomplete' | 'ambiguous';
    model?: string;
  }>[];
}

// ------------------------------------------------------------------------------------------------
//                Public vocabulary for replay and bounded, private observations
// ------------------------------------------------------------------------------------------------

function member(...items: string[]) {
  return (value: unknown): value is string => typeof value === 'string' && items.includes(value);
}

export function isClaudeCodeControlModel(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 160 && /^[a-zA-Z0-9][a-zA-Z0-9_.:+-]*(?:\[1m\])?$/u.test(value);
}

const routers = new Set(['auto', 'auto-smart', 'router', 'default', 'claude-default']);
export function isClaudeCodeSelector(value: unknown): value is string {
  return isClaudeCodeControlModel(value) && !routers.has(value.toLowerCase().replace(/\[1m\]$/u, ''));
}

export const isClaudeCodeControlMode = member('default', 'acceptEdits', 'plan', 'dontAsk', 'auto', 'bypassPermissions');
export const isClaudeCodeControlEffort = member('low', 'medium', 'high', 'xhigh', 'max');

// A request for Fast can be unavailable or rate-limited. Only an active report
// contradicts an explicit opt-out. Omission leaves the decision to Claude Code.
export function conflictsWithClaudeCodeFastMode(selected: unknown, state: unknown): boolean {
  return selected === false && state === 'on';
}

const builtins = Object.freeze([
  'Agent', 'Task', 'AskUserQuestion', 'Bash', 'CronCreate', 'CronDelete', 'CronList', 'Edit', 'EnterPlanMode',
  'EnterWorktree', 'ExitPlanMode', 'ExitWorktree', 'Glob', 'Grep', 'ListAgents', 'ListMcpResourcesTool',
  'ReadMcpResourceTool', 'ReadMcpResourceDirTool', 'LSP', 'Monitor', 'NotebookEdit', 'PowerShell', 'Read', 'SendMessage',
  'Skill', 'TaskCreate', 'TaskGet',
  'TaskList', 'TaskOutput', 'TaskStop', 'TaskUpdate', 'TodoWrite', 'ToolSearch', 'WebFetch', 'WebSearch', 'Write',
]);
export const claudeCodeToolRules = Object.freeze({
  allowedTools: builtins,
  disallowedTools: Object.freeze([...builtins, 'Agent(fork)', 'mcp__*']),
});
export const isClaudeCodeControlTool = member(...builtins);
export const isClaudeCodeTerminalSubtype = member(
  'success', 'error_during_execution', 'error_max_turns', 'error_max_budget_usd', 'error_max_structured_output_retries',
);
export const isClaudeCodeTerminalReason = member(
  'completed', 'stop_hook_prevented', 'hook_stopped', 'background_requested', 'aborted_streaming', 'aborted_tools',
  'max_turns', 'budget_exhausted', 'prompt_too_long', 'blocking_limit', 'rapid_refill_breaker',
  'five_hour_line_reached', 'image_error', 'model_error', 'conversation_ended', 'api_error',
  'malformed_tool_use_exhausted', 'structured_output_retry_exhausted', 'tool_deferred', 'tool_deferred_unavailable',
  'turn_setup_failed',
);

/** These values travel with the validated initialize frame instead of the spawn arguments. */
export function claudeCodeInitializeField(choice: Partial<ClaudeCodeControlSelection>, field: ClaudeCodeControlField) {
  if (field === 'plugins') return true;
  if (field === 'mcpServers' || field === 'mcpServersDelivery') return choice.mcpServersDelivery === 'initialize';
  return choice.settingsDelivery === 'initialize' && [
    'settingsDelivery', 'inlineSettings', 'autoMemoryDirectory', 'plansDirectory', 'autoMemoryEnabled',
    'compaction', 'autoCompactWindow', 'fastMode', 'sandbox',
  ].includes(field);
}
