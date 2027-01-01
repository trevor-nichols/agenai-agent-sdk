// ------------------------------------------------------------------------------------------------
//                comparison.ts - One native account and menu observation on a single connection
// ------------------------------------------------------------------------------------------------

import { isDeepStrictEqual } from 'node:util';

import type { AgentConfigurationCatalog } from '@agen-ai/agent-protocol';

import type { CodexControlBinding } from '../controls/runtime.js';
import type { CodexEffectiveSettings } from '../effectiveSettings.js';
import type { CodexAppServerClient } from '../client.js';
import { CODEX_INFERRED_CREDENTIAL_LENGTH } from '../credentialValues.js';
import type { CodexDisplay } from '../displayText.js';
import type { CodexAuthMode } from '../homeLayout.js';
import type { CodexJsonObject, CodexJsonValue } from '../protocol.js';
import { readVerifiedCodexCatalog, assertVerifiedCatalogPublication, verifiedCatalogDefaults } from './catalog.js';
import { readVerifiedCodexIdentity } from './identity.js';

export interface CodexVerificationSource {
  readonly route: CodexAuthMode;
  readonly authorityRevision?: string;
  readonly readModelCatalog?: CodexControlBinding['readModelCatalog'];
  readonly protectedValues: readonly string[];
  readonly display: CodexDisplay;
  readonly publish: (value: AgentConfigurationCatalog) => AgentConfigurationCatalog;
}

export interface CodexVerifiedObservation {
  readonly catalog: AgentConfigurationCatalog;
  readonly effective: CodexEffectiveSettings;
  readonly signature: string;
  readonly identity: string;
  readonly privacy: CodexVerificationPrivacy;
  /** Detects changes queued behind earlier messages without competing with the connection reader. */
  readonly assertCurrent: () => void;
}

// Only compare string values. Structural fields such as "version" cannot carry native identity.
function repeatsPrivateValue(value: unknown, sensitive: ReadonlySet<string>, revision?: string): boolean {
  if (typeof value === 'string') {
    // Host revisions never reach the native process. A short counter such as 1 may occur inside a model ID.
    if (revision && (value === revision || (revision.length >= CODEX_INFERRED_CREDENTIAL_LENGTH && value.includes(revision)))) return true;
    for (const item of sensitive) if (item && value.includes(item)) return true;
    return false;
  }
  return !!value && typeof value === 'object' && Object.values(value).some((child) => repeatsPrivateValue(child, sensitive, revision));
}

export interface CodexVerificationPrivacy {
  readonly remember: (values: readonly string[]) => void;
  readonly protects: (value: unknown) => boolean;
  /** Paths matter for route diagnostics, but ordinary file output can name the working directory. */
  readonly protectsAccount: (value: string) => boolean;
}

/** The single-use binding owns this history. Later reads can omit or change account contact details. */
function createPrivacy({ protectedValues, authorityRevision }: CodexVerificationSource, cwd: string): CodexVerificationPrivacy {
  const paths = new Set([...protectedValues, cwd]);
  const values = new Set<string>();
  // Bound native additions without ever evicting a previously protected value.
  const limit = 32;
  let remainingCodeUnits = 64 * 1024;
  return {
    remember(additions) {
      for (const value of additions) {
        if (values.has(value)) continue;
        if (values.size >= limit || value.length > remainingCodeUnits) {
          remainingCodeUnits = -1;
          throw new Error('identity_unavailable');
        }
        values.add(value);
        remainingCodeUnits -= value.length;
      }
    },
    protects: (value) => remainingCodeUnits < 0 || repeatsPrivateValue(value, values, authorityRevision) || repeatsPrivateValue(value, paths),
    protectsAccount: (value) => remainingCodeUnits < 0 || repeatsPrivateValue(value, values, authorityRevision),
  };
}

/** Opt-in reads share the same identity bracket as the original verified catalog. */
interface ControlInspection {
  readonly model: (row: CodexJsonObject) => void;
  readonly read: (config: CodexJsonValue, imageAccount: boolean) => Promise<void>;
  readonly confirm: (config: CodexJsonValue) => void;
}

export async function observeVerifiedCodex(
  source: CodexVerificationSource, client: CodexAppServerClient, cwd: string, signal: AbortSignal, verify: () => void,
  privacy = createPrivacy(source, cwd),
  controls?: ControlInspection,
): Promise<CodexVerifiedObservation> {
  const { route } = source;
  const assertCurrent = () => {
    verify();
    signal.throwIfAborted();
    if (controls) client.assertControlCatalogCurrent();
    client.assertVerifiedAuthentication(route);
  };
  assertCurrent();
  const before = await readVerifiedCodexIdentity(client, cwd, route, signal, assertCurrent);
  privacy.remember(before.sensitive);
  assertCurrent();
  const read = await readVerifiedCodexCatalog(client, cwd, before.config, source.display, signal, (value) => {
    if (privacy.protects(value)) throw new Error('catalog_incomplete');
  }, controls?.model);
  assertCurrent();
  if (controls) {
    await controls.read(before.config, before.imageAccount);
    assertCurrent();
  }
  const after = await readVerifiedCodexIdentity(client, cwd, route, signal, assertCurrent);
  privacy.remember(after.sensitive);
  assertCurrent();
  if (before.identity !== after.identity || (controls && before.imageAccount !== after.imageAccount)) throw new Error('account_changed');
  controls?.confirm(after.config);
  if (!isDeepStrictEqual(verifiedCatalogDefaults(before.config), verifiedCatalogDefaults(after.config))) throw new Error('catalog_incomplete');
  let catalog: AgentConfigurationCatalog;
  try {
    catalog = source.publish(read.catalog);
    assertVerifiedCatalogPublication(catalog, read.signature);
    if (privacy.protects(catalog)) throw new Error('catalog_incomplete');
  } catch {
    throw new Error('catalog_incomplete');
  }
  assertCurrent();
  return { identity: before.identity, signature: read.signature, catalog, effective: read.effective, privacy, assertCurrent };
}
