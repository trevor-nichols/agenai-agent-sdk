// ------------------------------------------------------------------------------------------------
//                controlTypes.ts - One approved Cursor Local session and its first send
// ------------------------------------------------------------------------------------------------

import type { ControlReceipt, ControlReceiptObserver } from '@agen-ai/provider-kit';

import type { CursorSelectionModel } from './runSelectionFields.js';

export const cursorControlTools = Object.freeze([
  'shell', 'read', 'edit', 'grep', 'glob', 'ls', 'task', 'mcp', 'webSearch', 'delete', 'readLints',
  'webFetch', 'semSearch', 'updateTodos', 'readTodos', 'askQuestion', 'await', 'generateImage', 'applyAgentDiff',
] as const);
export const cursorControlSettingSources = Object.freeze(['project', 'user', 'team', 'mdm', 'plugins'] as const);

export type CursorControlTool = typeof cursorControlTools[number];
export type CursorControlSettingSource = typeof cursorControlSettingSources[number];
export type CursorControlModel = CursorSelectionModel;

export interface CursorControlSelection {
  readonly model: CursorControlModel;
  readonly tools?: readonly CursorControlTool[];
  readonly disallowedTools?: readonly CursorControlTool[];
  readonly settingSources?: readonly CursorControlSettingSource[];
  readonly sandboxEnabled?: boolean;
  readonly autoReview?: boolean;
  readonly enableAgentRetries?: boolean;
  /** Route native approval and elicitation requests to the approved host handlers. */
  readonly toolApproval?: 'host';
  readonly mcpElicitation?: 'host';
  readonly mode?: 'agent' | 'plan';
  /** Native main-loop limits, checked after calls. Neither guarantees a spending ceiling. */
  readonly maxSteps?: number;
  readonly maxOutputTokens?: number;
  /** Bind the first send to the session owner's cancellation signal. */
  readonly abortOnCancel?: true;
}

/** Inventory is observation only. The output marker comes from the private turn request. */
export type CursorControlField = keyof CursorControlSelection | 'structuredOutput' | 'toolInventory';
export type CursorControlReceipt = ControlReceipt<'cursor_sdk', CursorControlField>;
export type CursorControlObserver = ControlReceiptObserver<'cursor_sdk', CursorControlField>;

const preference = Object.freeze({ scope: 'session', earliest: 'unavailable' } as const);
const run = Object.freeze({ scope: 'run', earliest: 'unavailable' } as const);
export const cursorControlFields = Object.freeze({
  model: Object.freeze({ scope: 'session', earliest: 'before_input' } as const),
  tools: preference, disallowedTools: preference, settingSources: preference, sandboxEnabled: preference,
  autoReview: preference, enableAgentRetries: preference, toolApproval: preference, mcpElicitation: preference,
  mode: run, maxSteps: run, maxOutputTokens: run, structuredOutput: run, abortOnCancel: run,
} satisfies Record<Exclude<CursorControlField, 'toolInventory'>, object>);

// Cursor's Local catalog can synthesize "default" for "auto-smart" even when "auto" is already taken.
// Also reserve generic router and host default IDs. Native observations may still contradict a concrete choice.
const routingIds = new Set(['auto', 'auto-smart', 'default', 'router', 'cursor-default']);

export function isConcreteCursorModel(id: string, aliases: readonly string[] = []): boolean {
  return !routingIds.has(id.toLowerCase()) && !aliases.some(alias => routingIds.has(alias.toLowerCase()));
}

export function isCursorControlIdentifier(value: unknown, kind: 'model' | 'parameter' = 'parameter'): value is string {
  return typeof value === 'string' && (kind === 'model' || value !== 'cursor-default') && value.length <= 160
    && /^[\p{L}\p{N}_][\p{L}\p{N}_.:+-]*$/u.test(value);
}

export interface CursorControlModelRow {
  readonly id: string;
  readonly displayName: string;
  /** Aliases identify routing conflicts. Only the canonical id is selectable. */
  readonly aliases: readonly string[];
  readonly parameters: readonly Readonly<{
    id: string;
    displayName?: string;
    values: readonly Readonly<{ value: string; displayName?: string }>[];
  }>[];
  /** Complete native tuples, never a Cartesian product of the parameter domains. */
  readonly variants: readonly Readonly<{
    params: NonNullable<CursorControlModel['params']>;
    displayName: string;
    isDefault?: boolean;
    isMaxMode?: boolean;
  }>[];
}

export interface CursorControlMenu {
  readonly version: 1;
  readonly fields: typeof cursorControlFields;
  readonly models: readonly CursorControlModelRow[];
  readonly tools: readonly CursorControlTool[];
  readonly settingSources: readonly CursorControlSettingSource[];
  readonly sandboxEnabled: readonly boolean[];
  readonly modes: readonly NonNullable<CursorControlSelection['mode']>[];
  readonly runOptions?: Readonly<{
    maxSteps: boolean;
    maxOutputTokens: boolean;
    toolApproval: boolean;
    mcpElicitation: boolean;
    abortOnCancel: boolean;
    /** Canonical model IDs eligible for the private structured turn request. */
    structuredOutputModels: readonly string[];
  }>;
  readonly exclusions: readonly Readonly<{
    field: keyof CursorControlSelection;
    reason: 'unknown' | 'denied' | 'unsupported' | 'incomplete' | 'ambiguous';
    modelId?: string;
  }>[];
}
