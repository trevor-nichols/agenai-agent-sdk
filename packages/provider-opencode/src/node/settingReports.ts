// ------------------------------------------------------------------------------------------------
//                settingReports.ts - What OpenCode reports of a session's agent and model, and what the settings tell a turn - Dependencies: settingOwnership
// ------------------------------------------------------------------------------------------------

import { nativeRecord } from './events/types.js';
import type { OpenCodeNative } from './raw.js';
import {
  OPENCODE_UNREADABLE,
  openCodeSettingId,
  type OpenCodeModelRef,
  type OpenCodeSetting,
  type OpenCodeSettingValue,
  type OpenCodeUnreadable,
} from './settingOwnership.js';

/** A session's agent and model as OpenCode reports them: absent when it holds none, `OPENCODE_UNREADABLE` when it reports one in no readable form. */
export interface OpenCodeSessionState {
  readonly agent?: string | OpenCodeUnreadable;
  readonly model?: OpenCodeModelRef | OpenCodeUnreadable;
}

const reported = (value: unknown) => value !== undefined && value !== null;

/** `session.get`'s agent and model, read by OpenCode's own id rule (`openCodeSettingId`), as the catalogs are. */
export function parseOpenCodeSessionState(value: OpenCodeNative | undefined): OpenCodeSessionState {
  const session = nativeRecord(nativeRecord(value)?.data) ?? nativeRecord(value);
  const agent = openCodeSettingId(session?.agent);
  const model = nativeRecord(session?.model);
  const providerID = openCodeSettingId(model?.providerID);
  const id = openCodeSettingId(model?.id);
  const variant = openCodeSettingId(model?.variant);
  const readable = providerID !== undefined && id !== undefined && (variant !== undefined || !reported(model?.variant));
  return Object.freeze({
    ...(agent !== undefined ? { agent } : reported(session?.agent) ? { agent: OPENCODE_UNREADABLE } : {}),
    ...(readable ? { model: { providerID, id, ...(variant !== undefined ? { variant } : {}) } } : reported(session?.model) ? { model: OPENCODE_UNREADABLE } : {}),
  });
}

/** A setting write still possibly applied, whether its answer or its attributable read-back is missing. */
export const OPENCODE_SETTING_UNCONFIRMED = Object.freeze({ code: 'opencode_setting_unconfirmed',
  message: 'OpenCode did not confirm the session setting. The write may have been applied.' });

/** A choice that needs OpenCode's own model, which was not read or is unset: content-free, never published as applied. */
export const OPENCODE_SETTING_UNAPPLIED = Object.freeze({ code: 'opencode_setting_unapplied',
  message: 'OpenCode did not tell its own model in time, so the selected variant was not applied; OpenCode runs with its own.' });

/** A model written with OpenCode's default variant because its list lacks the variant the write would have carried. */
export const OPENCODE_VARIANT_NOT_SENT = 'opencode_variant_not_sent';

/**
 * What the settings tell a turn, each about one setting and value: a choice not applied (`unapplied`), a write OpenCode
 * has not confirmed (`unconfirmed`), the provider's value kept because OpenCode's own is unknown
 * (`unrestored`) or because what the session held before was reported in no readable form (`unreadable`); or a variant
 * left out of a model write (`variant_not_sent`), named only by ids the configuration catalog publishes.
 */
export type OpenCodeSettingNotice = Readonly<{ kind: 'unapplied' | 'unconfirmed' | 'unrestored' | 'unreadable'; setting: OpenCodeSetting;
  value?: OpenCodeSettingValue }> | Readonly<{ kind: 'variant_not_sent'; setting: 'model'; model?: string; variant?: string }>;

const NOTICE_CODES = Object.freeze({ unapplied: OPENCODE_SETTING_UNAPPLIED.code, unconfirmed: OPENCODE_SETTING_UNCONFIRMED.code,
  unrestored: 'opencode_default_not_restored', unreadable: 'opencode_setting_unreadable', variant_not_sent: OPENCODE_VARIANT_NOT_SENT } as const);

/** A notice's reason code, which close reports as a diagnostic, having no turn to tell. */
export const openCodeSettingNoticeCode = (entry: OpenCodeSettingNotice): string => NOTICE_CODES[entry.kind];

/** A notice as the warning a turn publishes: content-free but for the value a kept setting keeps. */
export function openCodeSettingNoticePayload(entry: OpenCodeSettingNotice): Readonly<{ code: string; message: string }> {
  if (entry.kind === 'variant_not_sent') {
    return { code: OPENCODE_VARIANT_NOT_SENT, message: `${entry.model ?? 'The session\'s model'} does not offer `
      + `${entry.variant === undefined ? 'the previous variant' : `the variant ${entry.variant}`}, so it was not sent.` };
  }
  if (entry.kind === 'unapplied') return OPENCODE_SETTING_UNAPPLIED;
  if (entry.kind === 'unconfirmed') return OPENCODE_SETTING_UNCONFIRMED;
  const value = entry.value as string | OpenCodeModelRef | undefined;
  const kept = typeof value === 'string' ? value : value ? `${value.providerID}/${value.id}` : `its current ${entry.setting}`;
  if (entry.kind === 'unreadable') {
    return { code: NOTICE_CODES.unreadable,
      message: `OpenCode reported the ${entry.setting} this session held before in a form the provider cannot read, so it keeps ${kept} rather than guess.` };
  }
  return { code: NOTICE_CODES.unrestored,
    message: `OpenCode's own ${entry.setting} is unknown, so this session keeps ${kept} until another value is chosen.` };
}
