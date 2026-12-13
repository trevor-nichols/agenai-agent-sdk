// ------------------------------------------------------------------------------------------------
//                unrestoredSettings.ts - The turn's warnings about Codex's configuration and stores it could not use - Dependencies: mapperEvent, permissionProfile
// ------------------------------------------------------------------------------------------------

import type { AgentProviderEventOutput } from '@agen-ai/agent-runtime';

import { CODEX_CREDENTIAL_STORES_NOT_REREAD } from '../ambientCredentials.js';
import { CODEX_CONFIGURATION_UNREAD } from '../client/ownConfiguration.js';
import { CODEX_RAW_DISPLAY, codexGuardedText, withCodexDisplay } from '../displayText.js';
import { CODEX_DECRYPTED_KEY_FORMS_PENDING } from '../keyDecryption.js';
import type { CodexConfigurationKey } from '../effectiveSettings.js';
import { createCodexRuntimeEvent } from '../mapperEvent.js';
import type { CodexRuntimeMappingContext } from '../mapperTypes.js';
import { CODEX_NATIVE_PERMISSION_FIELDS } from '../permissionProfile.js';
import type { CodexJsonValue } from '../protocol.js';

const KEPT_LABEL_MAX_LENGTH = 200;

/** A setting returned to Codex default whose own value is unknown, so the thread keeps the last value sent. */
export interface CodexUnrestoredSetting {
  readonly key: CodexConfigurationKey;
  readonly kept: CodexJsonValue;
}

const SETTING_NAMES: Readonly<Record<CodexConfigurationKey, string>> = Object.freeze({
  approval_policy: 'approval policy',
  approvals_reviewer: 'approvals reviewer',
  model: 'model',
  permission_profile: 'permission profile',
  reasoning_effort: 'reasoning effort',
  sandbox_mode: 'sandbox mode',
});

export function codexUnrestoredSettingWarning(context: CodexRuntimeMappingContext, setting: CodexUnrestoredSetting): AgentProviderEventOutput {
  const kept = typeof setting.kept !== 'string' ? 'granular'
    : CODEX_NATIVE_PERMISSION_FIELDS.find(({ key }) => key === setting.key)?.options
      .find(({ optionId }) => optionId === setting.kept)?.label
      ?? withCodexDisplay(context.display ?? CODEX_RAW_DISPLAY, () => codexGuardedText(setting.kept, { role: 'label', maxLength: KEPT_LABEL_MAX_LENGTH, canonical: true })?.text)
      ?? 'the last value sent';
  return createCodexRuntimeEvent(context, 'turn/start', {}, {
    type: 'runtime.warning',
    payload: {
      code: 'codex_default_not_restored',
      message: `Codex's own ${SETTING_NAMES[setting.key]} for this thread is unknown, so the thread keeps ${kept} until another value is chosen.`,
      context: { operation: 'turn/start', component: 'codex_app_server' },
    },
  });
}

/** The process's opening read was refused or not answered in time, so credentials its configuration names may stay unreplaced. */
export function codexConfigurationUnreadWarning(context: CodexRuntimeMappingContext): AgentProviderEventOutput {
  return createCodexRuntimeEvent(context, 'turn/start', {}, {
    type: 'runtime.warning',
    payload: {
      code: CODEX_CONFIGURATION_UNREAD,
      message: 'Codex did not finish reading its configuration, so credentials it names may not be replaced.',
      context: { operation: 'turn/start', component: 'codex_app_server' },
    },
  });
}

/** Passphrase attempts on an encrypted key were pending during this turn, so a decrypted form may not be replaced. */
export function codexDecryptionPendingWarning(context: CodexRuntimeMappingContext): AgentProviderEventOutput {
  return createCodexRuntimeEvent(context, 'turn/start', {}, {
    type: 'runtime.warning',
    payload: {
      code: CODEX_DECRYPTED_KEY_FORMS_PENDING,
      message: 'The provider was still trying protected values as an encrypted key\'s passphrase during this turn, so the key in decrypted form may not be replaced.',
      context: { operation: 'turn/start', component: 'codex_app_server' },
    },
  });
}

/**
 * A turn's warning about passphrase attempts, made as the turn starts: it warns once, at the start when attempts are
 * pending, or before what the turn publishes next once one is pending or a run began since.
 */
export function createCodexDecryptionNotice(client: Readonly<{ decryptionPending: () => boolean; decryptionRuns: () => number }>) {
  const runs = client.decryptionRuns();
  let warned = false;
  return (context: CodexRuntimeMappingContext): AgentProviderEventOutput[] => {
    if (warned || (!client.decryptionPending() && client.decryptionRuns() === runs)) return [];
    warned = true;
    return [codexDecryptionPendingWarning(context)];
  };
}

/** The stores Codex refreshes credentials into could not be read before this turn, so a refreshed one may not be replaced. */
export function codexCredentialStoresWarning(context: CodexRuntimeMappingContext): AgentProviderEventOutput {
  return createCodexRuntimeEvent(context, 'turn/start', {}, {
    type: 'runtime.warning',
    payload: {
      code: CODEX_CREDENTIAL_STORES_NOT_REREAD,
      message: 'The provider could not read the stores Codex refreshes credentials into before this turn, so a credential refreshed since may not be replaced.',
      context: { operation: 'turn/start', component: 'codex_app_server' },
    },
  });
}
