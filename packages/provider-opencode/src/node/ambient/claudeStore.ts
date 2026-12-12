// ------------------------------------------------------------------------------------------------
//                claudeStore.ts - Claude Code's credential stores learned by the fields its own writers give them (item 6) - Dependencies: credentialForms, json
// ------------------------------------------------------------------------------------------------

import { openCodeDerKeyForms } from '../credentialForms.js';
import { openCodeFieldClass, openCodeJsonLeaves, openCodeJsonRecord as record } from './json.js';

/**
 * A field's class: a credential, a private key stored as base64 PKCS#8 (learned with its PEM forms), configuration (a
 * value or a list of values), or a record of configuration whose own fields are classified (`fields`).
 */
export type ClaudeStoreField = 'credential' | 'private-key' | 'configuration' | Readonly<{ fields: Readonly<Record<string, ClaudeStoreField>> }>;
/**
 * A section of `.credentials.json`, by the shape its writers give it: one value (`value`); one record of fields
 * (`record`); a map of records, one a server, issuer or device (`entries`); a map of values (`values`); or a map whose
 * every value, at any depth, is a credential (`secrets`, a plugin's sensitive options).
 */
export type ClaudeStoreSection =
  | Readonly<{ shape: 'value' | 'values'; field: ClaudeStoreField }>
  | Readonly<{ shape: 'record' | 'entries'; fields: Readonly<Record<string, ClaudeStoreField>> }>
  | Readonly<{ shape: 'secrets' }>;

const OAUTH_SLOT = Object.freeze({ accessToken: 'credential', refreshToken: 'credential', expiresAt: 'configuration', scopes: 'configuration',
  clientId: 'configuration' } as const);
const GATEWAY = Object.freeze({ jwt: 'credential', idpRefreshToken: 'credential', url: 'configuration', expiresAt: 'configuration',
  tokenEndpoint: 'configuration', revocationEndpoint: 'configuration', email: 'configuration', vouchedAtLogin: 'configuration' } as const);
const HYBRID_BINDING = Object.freeze({ fields: { organizationUuid: 'configuration', gatewayUrl: 'configuration', issuer: 'configuration',
  clientId: 'configuration', authorizationUrl: 'configuration', tokenUrl: 'configuration', resource: 'configuration', scopes: 'configuration',
  bearerTokenType: 'configuration' } } as const);

/**
 * An MCP server's discovery state as 2.1.325's writers store it: what its builders return (`sDr`, `pLs`, `Nna`, `Hna`,
 * the authorization server's URL, whether its metadata was found, the metadata's URL, an XAA pin) and the fields its
 * writers set, the resource metadata's URL and two timestamps.
 */
const DISCOVERY_STATE = Object.freeze({ fields: { authorizationServerUrl: 'configuration', oauthMetadataFound: 'configuration',
  authServerMetadataUrl: 'configuration', xaaPinned: 'configuration', resourceMetadataUrl: 'configuration', tokenlessRejectedAt: 'configuration',
  registrationNotOfferedAt: 'configuration' } } as const);

/**
 * Every section and field Claude Code 2.1.325's own writers give its credential store (each `mutate` of the store,
 * read from the binary's bytes, `tests/claudeStoreDrift.test.ts`), each classified: the tokens, secrets, keys and the
 * trusted device's token are credentials; a server's name and URL, a client id, an issuer, a redirect URI, scopes, a
 * subscription, a rate-limit tier, an account's email and organization, timestamps, discovery metadata and TLS pins are
 * configuration. `slackTag`, which no writer gives the store but 2.1.325 still reads, dropping its legacy `lastBinding`
 * (a Slack binding's tokens), is classified by that alone: the binding is a credential, and its other fields fail closed.
 */
export const CLAUDE_CREDENTIAL_STORE: Readonly<Record<string, ClaudeStoreSection>> = Object.freeze({
  claudeAiOauth: { shape: 'record', fields: { ...OAUTH_SLOT, refreshTokenExpiresAt: 'configuration', subscriptionType: 'configuration',
    subscriptionTypeSource: 'configuration', subscriptionTypeVerifiedAt: 'configuration', rateLimitTier: 'configuration', loginEnded: 'configuration' } },
  cloudSessionsOauth: { shape: 'record', fields: { ...OAUTH_SLOT, organizationUuid: 'configuration', organizationName: 'configuration',
    accountEmail: 'configuration', standalone: 'configuration' } },
  cloudSessionsSignInEnded: { shape: 'value', field: 'configuration' },
  designOauth: { shape: 'record', fields: OAUTH_SLOT },
  enterpriseGateway: { shape: 'record', fields: GATEWAY },
  hybridOauth: { shape: 'record', fields: { ...OAUTH_SLOT, emailAddress: 'configuration', accountUuid: 'configuration',
    organizationUuid: 'configuration', oauthEnvironment: 'configuration' } },
  hybridGatewayAuth: { shape: 'record', fields: { ...GATEWAY, organizationUuid: 'configuration' } },
  hybridGatewayIdp: { shape: 'record', fields: { binding: HYBRID_BINDING, accountUuid: 'configuration', tokenEndpoint: 'configuration',
    bearer: 'credential', refreshToken: 'credential', bearerExpiresAt: 'configuration', receivedAt: 'configuration',
    signedInAt: 'configuration', settingsFetchedAt: 'configuration', grantedScopes: 'configuration', signedInAs: 'configuration' } },
  binding: { shape: 'record', fields: HYBRID_BINDING.fields },
  gatewayAllowlistEntries: { shape: 'values', field: 'configuration' },
  gatewayTrust: { shape: 'values', field: 'configuration' },
  mcpDiscoveryCacheKey: { shape: 'value', field: 'credential' },
  mcpOAuth: { shape: 'entries', fields: { accessToken: 'credential', refreshToken: 'credential', clientSecret: 'credential',
    serverName: 'configuration', serverUrl: 'configuration', expiresAt: 'configuration', scope: 'configuration', clientId: 'configuration',
    issuer: 'configuration', redirectUri: 'configuration', stepUpScope: 'configuration', discoveryState: DISCOVERY_STATE } },
  mcpOAuthClientConfig: { shape: 'entries', fields: { clientSecret: 'credential' } },
  mcpXaaIdp: { shape: 'entries', fields: { idToken: 'credential', expiresAt: 'configuration' } },
  mcpXaaIdpConfig: { shape: 'entries', fields: { clientSecret: 'credential' } },
  pluginSecrets: { shape: 'secrets' },
  slackTag: { shape: 'record', fields: { lastBinding: 'credential' } },
  trustedDeviceToken: { shape: 'value', field: 'credential' },
  trustedDeviceEnrolledAfterRefusalAtMs: { shape: 'value', field: 'configuration' },
  coworkRemoteDevice: { shape: 'entries', fields: { privateKeyPkcs8B64: 'private-key', rowPk: 'configuration' } },
});

/**
 * A field's credentials; each entry of a list there is judged as the field. One the list does not classify (a field a
 * newer Claude Code writes) fails closed, as a variable named for signing in does: unless its name is configuration's
 * (`tokenEndpoint`, `serverUrl`), it holds a credential (at `OPENCODE_INFERRED_MINIMUM` characters, as every value a
 * store gives does), and an object there is read field by field. An object in a field classified configuration is read
 * the same way, since the list classifies none of its keys; a record's fields by its own classes.
 */
function fieldValues(name: string, value: unknown, field?: ClaudeStoreField): string[] {
  if (Array.isArray(value)) return value.flatMap((entry) => fieldValues(name, entry, field));
  if (field === 'credential' || field === 'private-key') {
    const leaves = openCodeJsonLeaves(value);
    return field === 'private-key' ? leaves.flatMap((leaf) => [leaf, ...openCodeDerKeyForms(leaf)]) : leaves;
  }
  const nested = record(value);
  if (nested) {
    const classes: Readonly<Record<string, ClaudeStoreField>> = typeof field === 'object' ? field.fields : {};
    return Object.entries(nested).flatMap(([key, entry]) => fieldValues(key, entry, Object.hasOwn(classes, key) ? classes[key] : undefined));
  }
  return field === 'configuration' || openCodeFieldClass(name) === 'configuration' || typeof value !== 'string' || !value ? [] : [value];
}

const recordValues = (value: unknown, fields: Readonly<Record<string, ClaudeStoreField>>) =>
  Object.entries(record(value) ?? {}).flatMap(([name, entry]) => fieldValues(name, entry, Object.hasOwn(fields, name) ? fields[name] : undefined));

/** Every credential field of Claude Code's plaintext credential store, each section by its writers' fields. */
export function openCodeClaudeStoreValues(document: unknown): string[] {
  return Object.entries(record(document) ?? {}).flatMap(([name, value]) => {
    const section = Object.hasOwn(CLAUDE_CREDENTIAL_STORE, name) ? CLAUDE_CREDENTIAL_STORE[name]! : undefined;
    if (section === undefined) return fieldValues(name, value);
    switch (section.shape) {
      case 'value': return fieldValues(name, value, section.field);
      case 'values': return Object.entries(record(value) ?? {}).flatMap(([key, entry]) => fieldValues(key, entry, section.field));
      case 'record': return recordValues(value, section.fields);
      case 'entries': return Object.values(record(value) ?? {}).flatMap((entry) => recordValues(entry, section.fields));
      case 'secrets': return openCodeJsonLeaves(value);
    }
  });
}

/**
 * Claude Code's device keys (`.device-keys.json`, each device's `{ privateKeyPkcs8B64, rowPk }`): each private key,
 * wherever the file nests it, with its PEM forms; a row id, a version or a public key is ordinary text.
 */
export function openCodeClaudeDeviceKeyValues(document: unknown): string[] {
  const keys: string[] = [];
  const pending: unknown[] = [document];
  while (pending.length > 0) {
    const next = pending.pop();
    if (Array.isArray(next)) pending.push(...next);
    const value = record(next);
    if (!value) continue;
    for (const [name, entry] of Object.entries(value)) {
      if (name === 'privateKeyPkcs8B64' && typeof entry === 'string' && entry) keys.push(entry, ...openCodeDerKeyForms(entry));
      else pending.push(entry);
    }
  }
  return keys;
}
