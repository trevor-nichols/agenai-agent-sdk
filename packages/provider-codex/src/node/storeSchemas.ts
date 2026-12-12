// ------------------------------------------------------------------------------------------------
//                storeSchemas.ts - Every field the writers of the JSON stores Codex reads produce, classified, and what a store teaches - Dependencies: none
// ------------------------------------------------------------------------------------------------

/**
 * A credential field, a credential field that retains recursive masking for unsupported shapes, configuration,
 * a nested record classified on its own, a Google
 * credential classified by its own `type`, or a header map the header rule judges.
 */
export type CodexFieldClass = 'credential' | 'credential with fallback' | 'configuration' | 'google credential' | 'headers' | `record:${string}`;
type Fields = Readonly<Record<string, CodexFieldClass>>;

const C = 'credential' as const;
const K = 'configuration' as const;

/**
 * Codex 0.167.2's own store records, from its serde structs at `rust-v0.167.2`: `auth.json` (`AuthDotJson`,
 * `codex-rs/login/src/auth/storage.rs`, with `token_data.rs`, `bedrock_api_key.rs`, `bedrock_access_keys.rs` and
 * `agent-identity/src/lib.rs`), `.credentials.json` (`FallbackTokenEntry`, `rmcp-client/src/oauth.rs`; the keyring
 * holds `StoredOAuthTokens`) and `secrets/gateway_oauth.json` (`StoredToken`, `login/src/oauth_session_token.rs`).
 */
export const CODEX_STORE_FIELDS: Readonly<Record<string, Fields>> = {
  AuthDotJson: {
    auth_mode: K, OPENAI_API_KEY: C, tokens: 'record:TokenData', last_refresh: K,
    // Untagged: the JWT is a credential whole; its record form is classified below.
    agent_identity: C, personal_access_token: C, bedrock_api_key: 'record:BedrockApiKeyAuth', bedrock_access_keys: 'record:BedrockAccessKeysAuth',
  },
  // `id_token` is stored as the raw JWT.
  TokenData: { id_token: C, access_token: C, refresh_token: C, oauth_provenance: K, login_owner_id: K, account_id: K },
  AgentIdentityAuthRecord: {
    agent_runtime_id: K, agent_private_key: C, account_id: K, chatgpt_user_id: K, email: K, plan_type: K, chatgpt_account_is_fedramp: K, task_id: K,
  },
  AgentIdentityJwtClaims: {
    iss: K, aud: K, iat: K, exp: K, agent_runtime_id: K, agent_private_key: C, account_id: K, chatgpt_user_id: K, email: K, plan_type: K,
    chatgpt_account_is_fedramp: K,
  },
  BedrockApiKeyAuth: { api_key: C, region: K },
  BedrockAccessKeysAuth: { access_key_id: K, secret_access_key: C, session_token: C },
  FallbackTokenEntry: {
    server_name: K, server_url: K, issuer: K, client_id: K, access_token: C, expires_at: K, refresh_token: C, scopes: K, executor_owned: K,
  },
  // The OAuth token response holds the tokens; Codex keeps this record in the keyring, which the provider reports untraced.
  StoredOAuthTokens: { server_name: K, url: K, issuer: K, client_id: K, token_response: C, expires_at: K },
  StoredToken: { access_token: C, authorization_id: K, refresh_token: C, expires_at: K },
};

/**
 * The library-written stores, as their libraries' writers produce them: gcloud's and google-auth's credential files
 * (a service account key, an authorized user, an external account user, an external account and an impersonated
 * service account, from google-auth 2.63.1's `from_info` readers, rechecked against its main branch), and aws-config's
 * shared files and token caches: the AWS CLI v2's SSO cache, its tokens and client registrations as
 * `awscli/botocore/utils.py` writes them, and its login cache, as `awscli/customizations/login/utils.py` writes it and
 * aws-config 1.8.12's `login/cache.rs` reads it.
 */
export const LIBRARY_STORE_FIELDS: Readonly<Record<string, Fields>> = {
  'google service_account': {
    type: K, project_id: K, private_key_id: K, private_key: C, client_email: K, client_id: K, auth_uri: K, token_uri: K,
    auth_provider_x509_cert_url: K, client_x509_cert_url: K, universe_domain: K,
  },
  'google authorized_user': { type: K, client_id: K, client_secret: C, refresh_token: C, rapt_token: 'credential with fallback', quota_project_id: K, account: K, universe_domain: K },
  'google external_account_authorized_user': {
    type: K, audience: K, client_id: K, client_secret: C, refresh_token: C, token: C, expiry: K, token_url: K, token_info_url: K, revoke_url: K,
    quota_project_id: K, universe_domain: K,
  },
  // The subject token comes from the file, URL or command `credential_source` names, which its readers learn.
  'google external_account': {
    type: K, audience: K, subject_token_type: K, token_url: K, token_info_url: K, service_account_impersonation_url: K,
    service_account_impersonation: 'record:google impersonation options', client_id: K, client_secret: C,
    credential_source: 'record:google credential source', quota_project_id: K, workforce_pool_user_project: K, universe_domain: K, trust_boundary: K,
  },
  'google impersonation options': { token_lifetime_seconds: K },
  'google credential source': {
    file: K, url: K, headers: 'headers', format: 'record:google subject format', executable: 'record:google executable source',
    certificate: 'record:google certificate source', environment_id: K, region_url: K, regional_cred_verification_url: K, imdsv2_session_token_url: K,
  },
  'google subject format': { type: K, subject_token_field_name: K },
  'google executable source': { command: K, timeout_millis: K, output_file: K, interactive_timeout_millis: K },
  'google certificate source': { certificate_config_location: K, use_default_certificate_config: K, trust_chain_path: K },
  'google impersonated_service_account': {
    type: K, service_account_impersonation_url: K, source_credentials: 'google credential', delegates: K, quota_project_id: K, scopes: K,
    trust_boundary: K,
  },
  'aws profile': {
    aws_access_key_id: K, aws_secret_access_key: C, aws_session_token: C, region: K, output: K, role_arn: K, source_profile: K, sso_session: K,
  },
  // A token, or a client registration (`scopes` from either flow, `grantTypes` from the auth-code flow).
  'aws sso cache': {
    startUrl: K, region: K, accessToken: C, expiresAt: K, clientId: K, clientSecret: C, registrationExpiresAt: K, refreshToken: C,
    scopes: K, grantTypes: K,
  },
  'aws login cache': { accessToken: 'record:aws login access token', tokenType: K, refreshToken: C, idToken: C, clientId: K, dpopKey: C },
  'aws login access token': { accessKeyId: K, secretAccessKey: C, sessionToken: C, accountId: K, expiresAt: K },
};

const SCHEMAS: Readonly<Record<string, Fields>> = { ...CODEX_STORE_FIELDS, ...LIBRARY_STORE_FIELDS };
/** How deep the walk follows nested records by their schemas; deeper, every string fails closed. */
const MAX_DEPTH = 8;

function record(value: unknown): Readonly<Record<string, unknown>> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export interface CodexStoreString {
  readonly owner: object;
  readonly name: string;
  readonly text: string;
}

export function codexStoreString(owner: Readonly<Record<string, unknown>>, name: string): CodexStoreString[] {
  const text = Object.hasOwn(owner, name) ? owner[name] : undefined;
  return typeof text === 'string' && text.trim() !== '' ? [{ owner, name, text }] : [];
}

/** Every string at or under an unclassified field, with its position in the parsed document. */
export function codexEveryString(owner: object, name: string, child: unknown): CodexStoreString[] {
  const found: CodexStoreString[] = [];
  const pending = [{ owner, name, child }];
  while (pending.length > 0) {
    const next = pending.pop()!;
    if (typeof next.child === 'string') {
      if (next.child.trim() !== '') found.push({ owner: next.owner, name: next.name, text: next.child });
    } else if (next.child !== null && typeof next.child === 'object') {
      const owner = next.child;
      for (const [name, child] of Object.entries(owner)) pending.push({ owner, name, child });
    }
  }
  return found;
}

/** A Google credential's schema, by its `type`; undefined for a type google-auth's writers do not produce. */
export const codexGoogleSchema = (file: unknown) => {
  const type = record(file).type;
  return typeof type === 'string' && Object.hasOwn(LIBRARY_STORE_FIELDS, `google ${type}`) ? `google ${type}` : undefined;
};

/** The google-auth impersonation constructor admits these source types. */
export function codexGoogleImpersonationSource(file: unknown): string | undefined {
  const schema = codexGoogleSchema(file);
  return schema === 'google authorized_user' || schema === 'google service_account' ||
    schema === 'google external_account_authorized_user' ? schema : undefined;
}

/** A Google credential by its type's schema; of a type no writer produces, every string but the type itself, failing closed. */
export function codexGoogleCredentialSecrets(file: unknown, depth = 0): CodexStoreString[] {
  const schema = codexGoogleSchema(file);
  if (schema !== undefined) return codexClassifiedSecrets(file, schema, depth);
  const owner = record(file);
  return Object.entries(owner).flatMap(([name, child]) => name === 'type' ? [] : codexEveryString(owner, name, child));
}

/**
 * What a store record teaches, by `schema`: each credential field's string (a credential field holding anything else
 * teaches nothing, as its reader refuses it), and, failing closed, every string of a field the schema does not list
 * and of an object under a configuration field. A header map is the header rule's, and a Google credential is
 * classified by its own `type`, or fails closed whole when that type is unknown.
 */
export function codexClassifiedSecrets(value: unknown, schema: string, depth = 0): CodexStoreString[] {
  const fields = SCHEMAS[schema] ?? {};
  const owner = record(value);
  if (depth >= MAX_DEPTH && Array.isArray(value)) return Object.entries(value).flatMap(([name, child]) => codexEveryString(value, name, child));
  return Object.entries(owner).flatMap(([field, child]): CodexStoreString[] => {
    // These are supplier controls. Only the selected external-account supplier interprets their fields.
    if (schema.startsWith('google ') && (field === 'credential_source' ||
        (field === 'source_credentials' && schema !== 'google impersonated_service_account'))) return [];
    const kind = Object.hasOwn(fields, field) ? fields[field] : undefined;
    if (kind === undefined || depth >= MAX_DEPTH) return codexEveryString(owner, field, child);
    if (kind === 'credential') return codexStoreString(owner, field);
    if (kind === 'credential with fallback') return codexEveryString(owner, field, child);
    // A list of plain values is configuration; an object, alone or in a list, is not classified.
    if (kind === 'configuration') {
      if (Array.isArray(child)) return child.flatMap((item: unknown, index) =>
        item !== null && typeof item === 'object' ? codexEveryString(child, String(index), item) : []);
      return child !== null && typeof child === 'object' ? codexEveryString(owner, field, child) : [];
    }
    if (kind === 'headers') return [];
    if (kind === 'google credential') {
      const source = codexGoogleImpersonationSource(child);
      return source === undefined ? [] : codexClassifiedSecrets(child, source, depth + 1);
    }
    return depth + 1 >= MAX_DEPTH ? codexEveryString(owner, field, child)
      : codexClassifiedSecrets(child, kind.slice('record:'.length), depth + 1);
  });
}
