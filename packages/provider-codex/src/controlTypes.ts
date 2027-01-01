// ------------------------------------------------------------------------------------------------
//                controlTypes.ts - Approved Codex native choices for one thread and its first turn
// ------------------------------------------------------------------------------------------------

import type { ControlReceipt, ControlReceiptObserver } from '@agen-ai/provider-kit';

export type CodexControlAccess =
  | Readonly<{ kind: 'sandbox'; mode: 'read-only' | 'workspace-write' }>
  | Readonly<{ kind: 'profile'; id: string; extends?: ':read-only' | ':workspace' }>;
export type CodexControlTier = Readonly<{ kind: 'standard' }> | Readonly<{ kind: 'listed'; id: string }>;

export interface CodexControlSelection {
  /** Dispatch model, distinct from the picker's id. */
  readonly model: string;
  readonly reasoningEffort: string;
  readonly approvalPolicy?: 'on-request' | 'never';
  readonly approvalsReviewer?: 'user' | 'auto_review';
  readonly access?: CodexControlAccess;
  readonly serviceTier?: CodexControlTier;
  readonly collaboration?: 'default' | 'plan';
  readonly summary?: 'auto' | 'concise' | 'detailed' | 'none';
  readonly verbosity?: 'low' | 'medium' | 'high';
  readonly webSearch?: 'disabled' | 'cached' | 'indexed' | 'live';
  readonly shellTool?: boolean;
  readonly viewImage?: boolean;
  readonly imageGeneration?: boolean;
  readonly updatePlan?: boolean;
  readonly requestUserInput?: boolean;
}

/** An opening default is report-only. It cannot confirm the effort chosen for the turn. */
export type CodexControlField = keyof CodexControlSelection | 'openingReasoningEffort';
export type CodexControlReceipt = ControlReceipt<'codex', CodexControlField>;
export type CodexControlObserver = ControlReceiptObserver<'codex', CodexControlField>;

export const codexConfigPreferences = {
  verbosity: 'model_verbosity',
  webSearch: 'web_search',
  shellTool: 'features.shell_tool',
  viewImage: 'features.view_image',
  imageGeneration: 'features.image_generation',
  updatePlan: 'tools.update_plan.enabled',
  requestUserInput: 'tools.experimental_request_user_input.enabled',
} as const;

const opening = Object.freeze({ scope: 'session', earliest: 'before_input' } as const);
const active = Object.freeze({ scope: 'turn', earliest: 'during_run' } as const);
const preference = Object.freeze({ scope: 'session', earliest: 'unavailable' } as const);
export const codexControlFields = Object.freeze({
  model: opening, reasoningEffort: active, approvalPolicy: opening, approvalsReviewer: opening,
  access: opening, serviceTier: opening, collaboration: active,
  summary: active,
  verbosity: preference, webSearch: preference, shellTool: opening, viewImage: opening,
  imageGeneration: opening, updatePlan: preference, requestUserInput: preference,
} satisfies Record<keyof CodexControlSelection, object>);

export interface CodexControlModel {
  readonly id: string;
  readonly model: string;
  readonly label: string;
  readonly isDefault: boolean;
  readonly supportedReasoningEfforts: readonly string[];
  readonly defaultReasoningEffort: string;
  /** The native id "default" corresponds to an explicit standard tier. */
  readonly serviceTiers: readonly string[];
  readonly defaultServiceTier?: string;
  readonly multiAgentVersion?: string;
  /** Per-model input eligibility. Feature readback cannot establish a tool call. */
  readonly preferences?: Readonly<{
    summary: readonly NonNullable<CodexControlSelection['summary']>[];
    verbosity: readonly NonNullable<CodexControlSelection['verbosity']>[];
    shellTool: readonly boolean[];
    viewImage: readonly boolean[];
    imageGeneration: readonly boolean[];
  }>;
}

export interface CodexControlMenu {
  readonly version: 1;
  readonly fields: typeof codexControlFields;
  /** A field may be omitted only when its inherited resolution is eligible. */
  readonly inherit: readonly CodexControlField[];
  readonly models: readonly CodexControlModel[];
  readonly approvalPolicies: readonly ('on-request' | 'never')[];
  readonly approvalsReviewers: readonly ('user' | 'auto_review')[];
  readonly sandboxModes: readonly ('read-only' | 'workspace-write')[];
  readonly permissionProfiles: readonly string[];
  /** Explicit choices only. Include the exact parent with the selected ID for these named profiles. */
  readonly permissionProfileAliases?: readonly Readonly<{ id: string; extends: ':read-only' | ':workspace' }>[];
  readonly collaborationModes: readonly Readonly<{
    mode: 'default' | 'plan';
    model?: string;
    reasoningEffort?: string;
  }>[];
  readonly webSearchModes: readonly NonNullable<CodexControlSelection['webSearch']>[];
  readonly features: Readonly<Partial<Record<'shellTool' | 'viewImage' | 'imageGeneration', readonly boolean[]>>>;
  /** Resolve against the selected collaboration mode. Omission uses default. */
  readonly tools?: Readonly<Record<'default' | 'plan', Readonly<{
    updatePlan: readonly boolean[];
    requestUserInput: readonly boolean[];
  }>>>;
  readonly exclusions: readonly Readonly<{
    field: CodexControlField;
    reason: 'unknown' | 'denied' | 'unsupported' | 'incomplete' | 'ambiguous';
  }>[];
}
