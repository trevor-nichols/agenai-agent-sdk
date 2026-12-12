// ------------------------------------------------------------------------------------------------
//                savedAccounts.ts - OpenCode's saved accounts, as its own route reports them, learned by the credential set (A4, item 6) - Dependencies: ambient
// ------------------------------------------------------------------------------------------------

import { openCodeJsonEntries, openCodeJsonRecord, openCodeJsonStrings, type OpenCodeJson } from './ambient/json.js';
import type { OpenCodeCredentialObservation } from './credentialSources.js';
import { openCodeMcpOAuthClient, openCodeMcpOAuthForm } from './mcpOAuthCredentials.js';

/** OpenCode's own report of its store: every saved account with its key material (`credential.list`). */
export const OPENCODE_SAVED_ACCOUNTS_ROUTE = '/api/credential';

// The MCP core registration response schema defines these fields beside client_secret.
const MCP_CLIENT_CONFIGURATION = new Set([
  'redirect_uris', 'token_endpoint_auth_method', 'grant_types', 'response_types', 'application_type', 'client_name',
  'client_uri', 'logo_uri', 'scope', 'contacts', 'tos_uri', 'policy_uri', 'jwks_uri', 'jwks', 'software_id',
  'software_version', 'software_statement', 'client_id', 'client_id_issued_at', 'client_secret_expires_at', 'issuer',
]);

/** Both releases register the same mcp_<server hash> as the integration and OAuth method. */
function mcpMetadata(entry: OpenCodeJson | undefined, value: OpenCodeJson | undefined, metadata: OpenCodeJson | undefined) {
  const integration = entry?.integrationID;
  if (value?.type !== 'oauth' || typeof integration !== 'string' || !/^mcp_[a-f0-9]{16}$/u.test(integration)
    || value.methodID !== integration || typeof metadata?.serverUrl !== 'string') return undefined;
  return metadata;
}

/**
 * The key material of every saved account `GET /api/credential` reports, whatever OpenCode would choose among them, as
 * 2.2.5's credential schema holds it: a key's `key`, OAuth's `access` and `refresh`, and a credential its free-form
 * `metadata` holds by the named-map rule. A credential field can hold a value at any length. Account ids, labels and
 * methods are ordinary.
 */
export function openCodeSavedAccountObservations(answer: unknown): readonly OpenCodeCredentialObservation[] {
  const data = openCodeJsonRecord(answer)?.data;
  return Array.isArray(data) ? data.flatMap((item) => {
    const entry = openCodeJsonRecord(item);
    const value = openCodeJsonRecord(entry?.value);
    const metadata = openCodeJsonRecord(value?.metadata);
    const mcp = mcpMetadata(entry, value, metadata);
    const client = openCodeJsonRecord(mcp?.client);
    const clientMetadata = Object.fromEntries(Object.entries(client ?? {}).filter(([name]) => !MCP_CLIENT_CONFIGURATION.has(name)));
    const scalars = openCodeJsonStrings([value?.key, value?.access, value?.refresh])
      .map((value): OpenCodeCredentialObservation => ({ source: 'savedAccountReport', value }));
    return [...scalars, ...openCodeJsonEntries('savedAccountMetadata', metadata),
      ...openCodeJsonEntries('savedAccountMetadata', clientMetadata),
      ...openCodeMcpOAuthClient(client?.client_id, client?.client_secret), ...openCodeMcpOAuthForm(mcp && value?.refresh)];
  }) : [];
}

/** Where a saved-accounts read reports: when it begins, and whether it finished; only the latest begun decides. */
export interface OpenCodeSavedAccountsReads {
  readonly savedAccountsRead: () => (finished: boolean) => void;
}
