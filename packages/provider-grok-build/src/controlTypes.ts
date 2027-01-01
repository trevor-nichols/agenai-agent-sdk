// ------------------------------------------------------------------------------------------------
//                controlTypes.ts - Grok Build's verified menu and one fresh ACP session
// ------------------------------------------------------------------------------------------------

import { containsHostSensitiveMaterial, type ControlReceipt } from '@agen-ai/provider-kit';

export type GrokBuildControlPermissionMode = 'default' | 'auto' | 'bypassPermissions';

export type GrokBuildControlSelection = (
  /** A fresh caller-reserved UUID, separate from the Agent Protocol session ID. */
  | { readonly reservationId: string; readonly sessionIdentity?: never }
  /** Explicitly authorize Grok to assign the ID in a fresh isolated session. */
  | { readonly sessionIdentity: 'provider-assigned'; readonly reservationId?: never }
) & {
  readonly model: string;
  /** Select the model-specific option ID. The provider forwards its verified value. */
  readonly effort?: string;
  readonly permissionMode?: GrokBuildControlPermissionMode;
};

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
  reservationId: startup, sessionIdentity: startup, model: startup, effort: startup, permissionMode: configured,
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
  return value === 'default' || value === 'auto' || value === 'bypassPermissions';
}
