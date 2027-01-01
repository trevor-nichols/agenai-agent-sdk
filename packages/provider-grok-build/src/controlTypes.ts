// ------------------------------------------------------------------------------------------------
//                controlTypes.ts - Grok Build's verified menu and one fresh ACP session
// ------------------------------------------------------------------------------------------------

import { containsHostSensitiveMaterial, type ControlReceipt } from '@agen-ai/provider-kit';

const modes = ['default', 'acceptEdits', 'auto', 'dontAsk', 'bypassPermissions', 'plan'] as const;
export type GrokBuildControlPermissionMode = typeof modes[number];

export const grokBuildLaunchOptions = Object.freeze([
  'disableWebSearch', 'disableMemory', 'disableSubagents', 'disablePlan', 'disallowedTools', 'denyRules',
] as const);
export type GrokBuildLaunchOption = typeof grokBuildLaunchOptions[number];

// Inventory and permission rules use different native namespaces. No alias expansion at launch.
const originalToolIds = ['read_file', 'grep', 'search_replace', 'run_terminal_cmd', 'task'] as const;
const originalDenyRules = ['Bash', 'Edit', 'Read', 'Grep', 'MCPTool', 'WebFetch', 'WebSearch'] as const;
export const grokBuildToolIds = Object.freeze([...originalToolIds, 'web_search', 'web_fetch', 'list_dir'] as const);
export const grokBuildDenyRules = Object.freeze([...originalDenyRules, 'Task'] as const);
export type GrokBuildToolId = typeof grokBuildToolIds[number];
export type GrokBuildDenyRule = typeof grokBuildDenyRules[number];

export type GrokBuildControlSelection = (
  /** A fresh caller-reserved UUID, separate from the Agent Protocol session ID. */
  | { readonly reservationId: string; readonly sessionIdentity?: never }
  /** Explicitly authorize Grok to assign the ID in a fresh isolated session. */
  | { readonly sessionIdentity: 'provider-assigned'; readonly reservationId?: never }
) & {
  readonly model: string;
  /** Select the model-specific option ID. The provider forwards its verified value. */
  readonly effort?: string;
  /** Must match the isolated discovery launch. Applies only to this trial process. */
  readonly noAutoUpdate?: true;
  readonly permissionMode?: GrokBuildControlPermissionMode;
  /** Process-level native requests. No independent search/fetch, memory, child or Plan proof. */
  readonly disableWebSearch?: true;
  readonly disableMemory?: true;
  readonly disableSubagents?: true;
  readonly disablePlan?: true;
  /** Remove named built-ins from the requested inventory. */
  readonly disallowedTools?: readonly GrokBuildToolId[];
  /** Deny permission filters separately, without requesting inventory changes. */
  readonly denyRules?: readonly GrokBuildDenyRule[];
  /** The approved native percentage. Zero is a value, with no implied disable behavior. */
  readonly autoCompactThresholdPercent?: number;
  /** Use the host-registered web profile. The settings and domains remain private. */
  readonly webSettings?: 'registered';
  /** Require the registered Markdown instructions in this session's opening context. */
  readonly instructionFiles?: 'registered';
};

export function isGrokBuildAutoCompactThreshold(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 100 && !Object.is(value, -0);
}

export interface GrokBuildControlEffort {
  readonly id: string;
  readonly value: string;
  readonly label: string;
  readonly samplingModel: string;
  readonly isDefault?: boolean;
  readonly current?: boolean;
}

export interface GrokBuildControlModel {
  readonly id: string;
  readonly label: string;
  /** Available only for an approved profile after idle readback for every eligible pair. */
  readonly autoCompactThresholdPercent?: number;
  readonly contextWindow?: number;
  readonly current?: boolean;
  readonly isDefault?: boolean;
  readonly resolvedModelId?: string;
  readonly efforts: readonly GrokBuildControlEffort[];
  /** Present only when the empty probe verified an omitted effort. */
  readonly inherited?: Readonly<{ effort?: string; samplingModel: string }>;
}

const startup = Object.freeze({ scope: 'session', earliest: 'before_input' } as const);
const configured = Object.freeze({ scope: 'session', earliest: 'unavailable' } as const);
const prompt = Object.freeze({ scope: 'turn', earliest: 'during_run' } as const);

export const grokBuildControlFields = Object.freeze({
  reservationId: startup, sessionIdentity: startup, model: startup, effort: startup,
  noAutoUpdate: configured, permissionMode: configured,
  autoCompactThresholdPercent: startup, webSettings: configured, instructionFiles: startup,
  disableWebSearch: configured, disableMemory: configured, disableSubagents: configured, disablePlan: configured,
  disallowedTools: configured, denyRules: configured,
} satisfies Record<keyof GrokBuildControlSelection, object>);

export const grokBuildObservationFields = Object.freeze({
  effortValue: configured, samplingModel: startup, resolvedModelId: startup, promptResult: prompt, promptUsage: prompt,
});

export type GrokBuildControlField = keyof GrokBuildControlSelection | keyof typeof grokBuildObservationFields;
export type GrokBuildControlReceipt = ControlReceipt<'grok_build', GrokBuildControlField>;

export interface GrokBuildControlMenu {
  readonly version: 1;
  /** Fixed at discovery. Omission requires a caller-reserved UUID. */
  readonly sessionIdentity?: 'reserved' | 'provider-assigned';
  readonly fields: typeof grokBuildControlFields;
  readonly models: readonly GrokBuildControlModel[];
  /** Present only when the host approved native update suppression for this isolated discovery. */
  readonly noAutoUpdate?: true;
  /** The host registered a web profile for this discovery and Trial. */
  readonly webSettings?: 'registered';
  /** The host registered instruction files. Paths and contents remain private. */
  readonly instructionFiles?: 'registered';
  /** Only fields advertised by this installation under a clean or approved settings policy. */
  readonly launchOptions?: readonly GrokBuildLaunchOption[];
  readonly toolIds?: readonly GrokBuildToolId[];
  readonly denyRules?: readonly GrokBuildDenyRule[];
  readonly permissionModes: readonly GrokBuildControlPermissionMode[];
  readonly exclusions: readonly Readonly<{
    field: GrokBuildControlField;
    reason: 'unsupported' | 'denied' | 'incomplete' | 'ambiguous' | 'unknown';
    model?: string;
    effort?: string;
  }>[];
}

export function isGrokBuildReservationId(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(value);
}

export function isGrokBuildControlIdentifier(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:+-]{0,159}$/u.test(value) && !containsHostSensitiveMaterial(value);
}

const placeholders = new Set(['default', 'auto', 'router', 'grok-default', 'grok-session-choice']);

export function isGrokBuildControlModel(value: unknown): value is string {
  return isGrokBuildControlIdentifier(value) && !placeholders.has(value.toLowerCase());
}

export function isGrokBuildControlPermissionMode(value: unknown): value is GrokBuildControlPermissionMode {
  return modes.some(mode => mode === value);
}

function distinctMembers(value: unknown, names: readonly string[]): boolean {
  return Array.isArray(value) && value.length > 0 && value.length <= names.length
    && new Set(value).size === value.length && Array.from(value).every(id => names.includes(id));
}

// Receipt revisions 3 and 4 used the original vocabulary.
export function isOriginalGrokBuildToolList(value: unknown): boolean {
  return distinctMembers(value, originalToolIds);
}

export function isOriginalGrokBuildDenyRuleList(value: unknown): boolean {
  return distinctMembers(value, originalDenyRules);
}

export function isGrokBuildToolList(value: unknown): value is readonly GrokBuildToolId[] {
  return distinctMembers(value, grokBuildToolIds);
}

export function isGrokBuildDenyRuleList(value: unknown): value is readonly GrokBuildDenyRule[] {
  return distinctMembers(value, grokBuildDenyRules);
}

const overlappingFilters: Partial<Record<GrokBuildToolId, GrokBuildDenyRule>> = {
  read_file: 'Read', grep: 'Grep', search_replace: 'Edit', run_terminal_cmd: 'Bash',
  task: 'Task', web_search: 'WebSearch', web_fetch: 'WebFetch',
};

export function grokBuildConflictingOption(choice: Partial<GrokBuildControlSelection>): GrokBuildLaunchOption | undefined {
  if (choice.disablePlan && choice.permissionMode === 'plan') return 'disablePlan';
  if (choice.disableSubagents && choice.disallowedTools?.includes('task')) return 'disallowedTools';
  if (choice.disableSubagents && choice.denyRules?.includes('Task')) return 'denyRules';
  if (choice.webSettings && choice.disableWebSearch) return 'disableWebSearch';
  if (choice.webSettings || choice.disableWebSearch) {
    if (choice.disallowedTools?.some(id => id === 'web_search' || id === 'web_fetch')) return 'disallowedTools';
    if (choice.denyRules?.some(rule => rule === 'WebSearch' || rule === 'WebFetch')) return 'denyRules';
  }
  for (const id of choice.disallowedTools ?? []) {
    const filter = overlappingFilters[id];
    if (filter !== undefined && choice.denyRules?.includes(filter)) return 'denyRules';
  }
}

export function hasGrokBuildLaunchConflict(choice: Partial<GrokBuildControlSelection>): boolean {
  return grokBuildConflictingOption(choice) !== undefined;
}
