// ------------------------------------------------------------------------------------------------
//                mcpAuthStore.ts - Learn every credential Cursor's MCP OAuth store holds
// ------------------------------------------------------------------------------------------------

import { readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod/v4';
import { cursorFormBodySpelling, cursorGenuineToken, cursorHeaderCredentialForms, cursorJsonChild, cursorJsonLocation, cursorLearnedForms,
  cursorOAuthClientWireForms, cursorTrimmedCredential, isCursorCredentialValue,
  type CursorCredentialForm, type CursorJsonLocation } from './credentialValues.js';
import { optionalPath, readRegularFile, type McpReadOptions } from './mcpCredentials.js';
import { parseCursorMcpUrl } from './mcpUrlCredential.js';
import { classification, learnStoreValues, type StoreClassification } from './storeFields.js';

// Credential fields of the SDK's token schema and client registration schema
// (82.js VE and H5). native-ambient.inventory.json records both schemas.
export const cursorMcpAuthCredentialFields = {
  tokens: ['access_token', 'id_token', 'refresh_token'],
  clientInformation: ['client_secret', 'software_statement'],
} as const;
// The schemas' other fields, which hold no secret. `jwks` is any JSON (82.js), so it
// stays unclassified, and so does every field a store holds that its schema lacks. The
// step-up record holds scope names only (977.js Sx and the writers of writeRecord).
export const cursorMcpAuthOrdinaryFields = {
  tokens: ['token_type', 'expires_in', 'scope'],
  clientInformation: ['client_id', 'client_id_issued_at', 'client_secret_expires_at', 'redirect_uris', 'token_endpoint_auth_method',
    'grant_types', 'response_types', 'client_name', 'client_uri', 'logo_uri', 'scope', 'contacts', 'tos_uri', 'policy_uri',
    'jwks_uri', 'software_id', 'software_version'],
  scopeStepUp: ['grantedScopes', 'stepUpScopes', 'signInMissing', 'requestedScopes'],
} as const;
const tokenFields = classification(cursorMcpAuthCredentialFields.tokens, cursorMcpAuthOrdinaryFields.tokens);
// The fields Cursor's store writes on each entry (977.js AI).
export const cursorMcpAuthEntryFields = ['tokens', 'clientInfo', 'scopeStepUp'] as const;
const entryFields = new Map(Object.entries({
  tokens: tokenFields,
  clientInfo: classification(cursorMcpAuthCredentialFields.clientInformation, cursorMcpAuthOrdinaryFields.clientInformation),
  scopeStepUp: classification([], cursorMcpAuthOrdinaryFields.scopeStepUp),
} satisfies Record<typeof cursorMcpAuthEntryFields[number], StoreClassification>));

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

// The SDK uses the MCP OAuth VE and H5 schemas before exposing either record to the
// transports. D59's raw field census is independent of this wire eligibility.
const optionalString = z.string().optional();
const optionalStrings = z.array(z.string()).optional();
const optionalNumber = z.number().optional();
const oauthUrl = z.url().refine((value) => {
  const url = parseCursorMcpUrl(value);
  return url !== undefined && !['javascript:', 'data:', 'vbscript:'].includes(url.protocol);
});
const optionalUrl = oauthUrl.optional();
const optionalUrlOrEmpty = optionalUrl.or(z.literal(''));
const wireTokens = z.object({
  access_token: z.string(), token_type: z.string(), refresh_token: optionalString, id_token: optionalString,
  expires_in: z.coerce.number().optional(), scope: optionalString,
});
const wireClientInfo = z.object({
  client_id: z.string(), client_secret: optionalString, client_id_issued_at: optionalNumber, client_secret_expires_at: optionalNumber,
  redirect_uris: z.array(oauthUrl), token_endpoint_auth_method: optionalString, grant_types: optionalStrings, response_types: optionalStrings,
  client_name: optionalString, client_uri: optionalUrl, logo_uri: optionalUrlOrEmpty, scope: optionalString, contacts: optionalStrings,
  tos_uri: optionalUrlOrEmpty, policy_uri: optionalString, jwks_uri: optionalUrl, jwks: z.unknown().optional(),
  software_id: optionalString, software_version: optionalString, software_statement: optionalString,
});
const legacyTokens = (entry: unknown): entry is Readonly<Record<string, unknown>> =>
  isRecord(entry) && ('access_token' in entry || 'refresh_token' in entry) && !('tokens' in entry) && !('clientInfo' in entry);

// Cursor uses CURSOR_DATA_DIR as written whenever its trim is non-empty (977.js ko()).
function dataDirectory() {
  const configured = process.env.CURSOR_DATA_DIR;
  return configured?.trim() ? configured : join(homedir(), '.cursor');
}

type StoreSource = 'mcp-auth-store' | 'mcp-inline-auth-store';

function wireForm(value: string | undefined) {
  return value !== undefined && isCursorCredentialValue(value, 8)
    ? { value, token: cursorGenuineToken(cursorTrimmedCredential(value, 'http')) } : undefined;
}

function tokenWireForms(record: unknown): CursorCredentialForm[] {
  const tokens = wireTokens.safeParse(record);
  if (!tokens.success) return [];
  const access = wireForm(tokens.data.access_token);
  const refresh = wireForm(tokens.data.refresh_token);
  return [
    ...(access ? cursorHeaderCredentialForms('Authorization', access.value, 'Bearer ') : []),
    ...(refresh ? [cursorFormBodySpelling(refresh)] : []),
  ];
}

export function cursorMcpAuthStoreCredentials(stored: unknown, source: StoreSource = 'mcp-auth-store', written?: CursorJsonLocation) {
  const values: CursorCredentialForm[] = [];
  const raw = (value: string, location?: CursorJsonLocation) => cursorLearnedForms(source, value, location);
  const readers = { credential: raw, unclassified: raw };
  // The SDK keys any parsed object's entries by server name, an array's by index (977.js AI).
  const entries = stored !== null && typeof stored === 'object' ? Object.entries(stored) : [[undefined, stored] as const];
  // A single legacy entry makes the whole store a flat token map in both SDK releases.
  const legacy = entries.some(([, entry]) => legacyTokens(entry));
  for (const [name, entry] of entries) {
    const location = name === undefined ? written : cursorJsonChild(written, Array.isArray(stored) ? Number(name) : name);
    // Cursor writes only objects here; anything else is unclassified at every depth.
    if (!isRecord(entry)) {
      learnStoreValues(entry, undefined, readers, values, location);
      continue;
    }
    // The legacy layout keeps an entry's tokens on the entry itself (977.js AI).
    if (legacyTokens(entry)) {
      learnStoreValues(entry, tokenFields, readers, values, location);
    } else {
      for (const [field, child] of Object.entries(entry)) {
        learnStoreValues(child, entryFields.get(field), readers, values, cursorJsonChild(location, field));
      }
    }
    values.push(...tokenWireForms(legacy ? entry : entry.tokens));
    if (legacy) continue;
    const client = wireClientInfo.safeParse(entry.clientInfo);
    if (!client.success) continue;
    const secret = wireForm(client.data.client_secret);
    if (secret) values.push(...cursorOAuthClientWireForms(client.data.client_id, secret));
  }
  return values;
}

// Each project's MCP OAuth stores. Since 1.5.0 Cursor keeps inline servers' tokens in their
// own store of the same format.
export const cursorMcpAuthStoreFiles = ['mcp-auth.json', 'mcp-inline-auth.json'] as const;
const storeSources = { 'mcp-auth.json': 'mcp-auth-store', 'mcp-inline-auth.json': 'mcp-inline-auth-store' } as const;

export async function readCursorMcpAuthCredentials(options: McpReadOptions = {}) {
  const values: CursorCredentialForm[] = [];
  const projects = join(dataDirectory(), 'projects');
  const entries = await optionalPath(() => readdir(projects, { withFileTypes: true }), options) ?? [];
  // Every store is read at once under the caller's bound. One that cannot be read or
  // parsed is reported, and every other store is still learned.
  const stores = entries.filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
    .flatMap((entry) => cursorMcpAuthStoreFiles.map((name) => ({ path: join(projects, entry.name, name), source: storeSources[name] })));
  await Promise.all(stores.map(async ({ path: store, source }) => {
    let found: CursorCredentialForm[];
    try {
      const text = await readRegularFile(store, options);
      if (text === undefined) return;
      found = cursorMcpAuthStoreCredentials(JSON.parse(text), source, cursorJsonLocation(text, options.skipUnreadable));
    } catch {
      options.signal?.throwIfAborted();
      options.skipUnreadable?.();
      return;
    }
    for (const form of found) values.push(form);
    options.found?.(found);
  }));
  return values;
}
