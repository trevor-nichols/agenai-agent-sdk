// ------------------------------------------------------------------------------------------------
//                configurationCredentials.ts - No Codex process publishes before its configuration's credentials are known - Dependencies: unoffered
// ------------------------------------------------------------------------------------------------

import type { CodexAppServerClient } from './client.js';
import { CODEX_CONFIGURATION_CREDENTIALS_UNTRACED, codexUntracedCredentialSites } from './credentialSites.js';
import { CODEX_AMBIENT_UNTRACED_SITES } from './credentialSources.js';
import { codexFailureWithoutExit, type CodexProcessFailureObserver } from './diagnostics.js';
import { codexRecord, codexString } from './protocol.js';
import { codexMethodUnoffered } from './client/unoffered.js';

/** Where Codex reads its configuration: its home and the project layers of the working directory. */
export interface CodexConfigurationScope {
  readonly env: NodeJS.ProcessEnv;
  readonly workingDirectory: string;
}

export interface CodexConfigurationCredentials {
  /** Resolves once a `config/read` for the scope has been learned, reading one in a probe of its own if none has. */
  readonly before: (scope: CodexConfigurationScope, signal?: AbortSignal) => Promise<void>;
  /** Another read of the scope's configuration (readiness, the catalog's probe) was learned. */
  readonly learned: (scope: CodexConfigurationScope) => void;
}

const scopeKey = (scope: CodexConfigurationScope) => JSON.stringify([scope.env.CODEX_HOME ?? null, scope.workingDirectory]);

/**
 * Credentials Codex's configuration names join the instance's set when a `config/read` is learned, so a process
 * for a scope starts only after one read of that scope succeeded. Concurrent starts share one read, a failed read
 * leaves the next start to try again, and a Codex without `config/read` names none.
 */
export function createCodexConfigurationCredentials(
  read: (scope: CodexConfigurationScope, signal: AbortSignal) => Promise<void>,
): CodexConfigurationCredentials {
  const learned = new Set<string>();
  const reading = new Map<string, Promise<void>>();
  return Object.freeze<CodexConfigurationCredentials>({
    learned: (scope) => { learned.add(scopeKey(scope)); },
    async before(scope, signal) {
      signal?.throwIfAborted();
      const key = scopeKey(scope);
      if (learned.has(key)) return;
      let current = reading.get(key);
      if (!current) {
        current = read(scope, new AbortController().signal).then(() => { learned.add(key); }, (error: unknown) => {
          if (codexMethodUnoffered(error, 'config/read')) learned.add(key);
        }).finally(() => { reading.delete(key); });
        reading.set(key, current);
      }
      if (signal === undefined) return current;
      let onAbort = () => {};
      try {
        await Promise.race([current, new Promise<never>((_, reject) => {
          onAbort = () => reject(signal.reason);
          signal.addEventListener('abort', onAbort, { once: true });
        })]);
      } finally {
        signal.removeEventListener('abort', onAbort);
      }
    },
  });
}

const BUILTIN_PROFILES = new Set([':read-only', ':workspace', ':danger-full-access']);
const MANAGED_PROFILE_REASON = 'codex_managed_permission_profile_credentials_undiscoverable';

/**
 * ConfigRequirements exposes profile names, but only ConfigRead exposes their definitions. A configured site whose
 * value only Codex sees (a command, a file, a token it obtains, a masked value) leaves protection partial too.
 */
export function inspectCodexConfigurationProtection(
  client: CodexAppServerClient,
  read: unknown,
  onFailure: CodexProcessFailureObserver | undefined,
): { status: 'partial'; reason: string; sites?: readonly string[] } | undefined {
  const { requirements, untraced: managedSites, refusal } = client.managedRequirements();
  if (refusal) throw refusal.error;
  const config = codexRecord(codexRecord(read).config);
  const sites = [...managedSites];
  for (const provider of Object.values(codexRecord(config.model_providers))) {
    const gateway = codexRecord(codexRecord(provider).gateway_oauth);
    if (typeof gateway.authorization_url === 'string' && gateway.credential_export == null && gateway.credentials_store !== 'file') {
      sites.push(CODEX_AMBIENT_UNTRACED_SITES.gatewayOAuth);
      break;
    }
  }
  const profiles = codexRecord(config.permissions);
  const allowed = Object.entries(codexRecord(requirements.allowedPermissionProfiles))
    .flatMap(([name, enabled]) => enabled === true ? [name] : []);
  for (const selected of [codexString(config.default_permissions), codexString(requirements.defaultPermissions)]) {
    if (selected !== undefined) allowed.push(selected);
  }
  const managed = !allowed.every((name) => BUILTIN_PROFILES.has(name) || Object.hasOwn(profiles, name));
  if (managed) onFailure?.(codexFailureWithoutExit(MANAGED_PROFILE_REASON));
  // The process's opening read already reported a site only Codex sees, plugins' included.
  const opened = client.openingUntraced();
  const untraced = opened ?? codexUntracedCredentialSites(config).length > 0;
  if (untraced && opened === undefined || !untraced && sites.length > 0) onFailure?.(codexFailureWithoutExit(CODEX_CONFIGURATION_CREDENTIALS_UNTRACED));
  const reason = managed ? MANAGED_PROFILE_REASON : untraced || sites.length > 0 ? CODEX_CONFIGURATION_CREDENTIALS_UNTRACED : undefined;
  return reason === undefined ? undefined : { status: 'partial', reason, ...(sites.length === 0 ? {} : { sites }) };
}
