// ------------------------------------------------------------------------------------------------
//                storeFields.ts - The credential fields of the stores Codex reads, from Codex's own structs - Dependencies: node:crypto
// ------------------------------------------------------------------------------------------------

import { createPrivateKey, type KeyObject } from 'node:crypto';

import { codexEscapedForm, codexPythonFormSpelling, codexQuotedText, codexWhatwgFormSpelling, type CodexQuotedSource } from './credentialSpellings.js';
import { codexStoredValue, type CodexStoredValue } from './credentialValues.js';
import { codexClassifiedSecrets, codexEveryString, codexGoogleCredentialSecrets, type CodexStoreString } from './storeSchemas.js';

function record(value: unknown): Readonly<Record<string, unknown>> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** The exact JSON document of a JWT's payload, as Codex decodes its claims. */
function jwtPayload(token: string): string | undefined {
  const payload = token.split('.')[1];
  return payload === undefined ? undefined : Buffer.from(payload, 'base64url').toString('utf8');
}

/**
 * Codex's `AuthDotJson`, by its classified fields (`storeSchemas.ts`): `OPENAI_API_KEY`; `tokens` (`TokenData`)
 * `id_token`, `access_token` and `refresh_token`; `agent_identity`, untagged, either a JWT whose claims Codex decodes
 * (`agent_private_key` among them) or an `AgentIdentityAuthRecord`; `personal_access_token`, a string;
 * `bedrock_api_key.api_key`; and `bedrock_access_keys` `secret_access_key` and `session_token`. A field none of
 * those lists, or an object under a configuration field, fails closed.
 */
export function codexAuthSecrets(auth: unknown): readonly NativeStoreString[] {
  const { agent_identity, tokens } = record(auth);
  return [...nativeRefreshForms(codexClassifiedSecrets(auth, 'AuthDotJson'), tokens), ...codexClassifiedSecrets(agent_identity, 'AgentIdentityAuthRecord')];
}

export function codexIdentityClaimValues(auth: unknown): readonly CodexStoredValue[] {
  const identity = record(auth).agent_identity;
  const payload = typeof identity === 'string' ? jwtPayload(identity) : undefined;
  if (payload === undefined) return [];
  const literals: CodexStoreLiterals = new WeakMap();
  let claims: unknown;
  try {
    claims = codexParseStoreJson(payload, literals);
  } catch {
    return [];
  }
  return codexJsonValues('identityClaims', codexClassifiedSecrets(claims, 'AgentIdentityJwtClaims'), literals);
}

interface NativeStoreString extends CodexStoreString {
  readonly refreshForm?: true;
}

/** Only a direct string refresh_token in the selected record is sent by a native refresh request. */
function nativeRefreshForms(values: readonly CodexStoreString[], owner: unknown): readonly NativeStoreString[] {
  return values.map((value) => value.owner === owner && value.name === 'refresh_token' ? { ...value, refreshForm: true } : value);
}

/** Each record of a store keyed by name, by `schema`; anything there that is no record fails closed. */
function keyedRecords(file: unknown, schema: string): NativeStoreString[] {
  const owner = record(file);
  return Object.entries(owner).flatMap(([name, entry]) =>
    entry !== null && typeof entry === 'object' && !Array.isArray(entry) ? nativeRefreshForms(codexClassifiedSecrets(entry, schema), entry) : codexEveryString(owner, name, entry));
}

/** Logins Codex turns into credentials at run time, or that reach Codex's backend and its remote plugin catalog. */
export function codexAuthLogin(auth: unknown): Readonly<{ backend: boolean; derived?: 'personal access token' | 'agent identity' }> {
  const file = record(auth);
  const mode = typeof file.auth_mode === 'string' ? file.auth_mode : undefined;
  const derived = mode === 'personalAccessToken' || (mode === undefined && file.personal_access_token != null) ? 'personal access token'
    : mode === 'agentIdentity' || (mode === undefined && file.agent_identity != null) ? 'agent identity' : undefined;
  const backend = ['chatgpt', 'chatgptAuthTokens', 'agentIdentity', 'personalAccessToken'].includes(mode ?? '')
    || (mode === undefined && (Object.keys(record(file.tokens)).length > 0 || derived !== undefined));
  return { backend, ...(derived ? { derived } : {}) };
}

/** Codex's `secrets/gateway_oauth.json`: each `StoredToken`, by name, by its classified fields. */
export const codexGatewaySecrets = (file: unknown): readonly NativeStoreString[] => keyedRecords(file, 'StoredToken');

/** Codex's `.credentials.json`: each `FallbackTokenEntry`, by name, by its classified fields. */
export const codexOAuthSecrets = (file: unknown): readonly NativeStoreString[] => keyedRecords(file, 'FallbackTokenEntry');

// ------------------------------------------------------------------------------------------------
//                A Value As Its Store Writes It
// ------------------------------------------------------------------------------------------------

/** The written string at each property or array index of the parsed store. */
export type CodexStoreLiterals = WeakMap<object, Map<string, string>>;

export { codexEscapedForm };

export function codexRecordStoreLiteral(literals: CodexStoreLiterals, owner: object, name: string, raw: string | undefined): void {
  const fields = literals.get(owner);
  if (raw === undefined) fields?.delete(name);
  else if (fields !== undefined) fields.set(name, raw);
  else literals.set(owner, new Map([[name, raw]]));
}

/** The native JSON parser associates the retained spelling with the exact property it decoded. */
export function codexParseStoreJson(text: string, literals: CodexStoreLiterals,
  numberValue?: (owner: object, name: string, value: number, raw: string) => number): unknown {
  return JSON.parse(text, function readField(this: object, name: string, value: unknown, context?: { source?: string }) {
    if (typeof value === 'number' && context?.source !== undefined && numberValue !== undefined) {
      return numberValue(this, name, value, context.source);
    }
    if (typeof value === 'string' && context?.source !== undefined) {
      const raw = context.source.slice(1, -1);
      if (raw !== codexEscapedForm(value)) codexRecordStoreLiteral(literals, this, name, raw);
    }
    return value;
  });
}

export const codexStoreSpelling = (key: CodexQuotedSource, text: string, forms: Iterable<string> | undefined) =>
  codexQuotedText(key, text, forms ?? [text]);

/** A JSON store's classified fields with the exact spellings its reader recorded, and the form spelling of those `form` names. */
export const codexJsonValues = (key: Extract<CodexQuotedSource, 'authStore' | 'identityClaims' | 'oauthStore' | 'gatewayStore' | 'awsSsoCache' | 'awsLoginCache' | 'googleAccount' | 'googleSubjectJson' | 'googleExecutable'>,
  values: readonly NativeStoreString[], literals: CodexStoreLiterals, form?: (value: CodexStoreString) => boolean): CodexStoredValue[] =>
  values.map((value) => {
    const spelled = codexStoreSpelling(key, value.text, codexFieldSpelling(literals, value.owner, value.name));
    if (value.refreshForm) return codexStoredValue(codexWhatwgFormSpelling(spelled));
    return codexStoredValue(form?.(value) ? codexPythonFormSpelling(spelled) : spelled);
  });

export function codexFieldSpelling(literals: CodexStoreLiterals, owner: object, name: string): readonly string[] {
  const raw = literals.get(owner)?.get(name);
  return raw === undefined ? [] : [raw];
}

/** A private-key block of a PEM file, as google-auth's `_KEY_REGEX` and rustls's PEM reader find it. */
const PEM_PRIVATE_KEY = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]+?-----END [A-Z ]*PRIVATE KEY-----/gu;

/** The same key as a tool converting the block prints it: PKCS#8, and PKCS#1 or SEC1 where the key type has one. */
function derivedPemForms(block: string): string[] {
  let key: KeyObject;
  try {
    key = createPrivateKey(block);
  } catch {
    // An encrypted block, or one no parser reads, has no derived form without its passphrase.
    return [];
  }
  return keyForms(key);
}

/** A PKCS#8 block encrypted whole, or a traditional one whose header says it is. */
const PEM_ENCRYPTED = /-----BEGIN ENCRYPTED PRIVATE KEY-----|Proc-Type:\s*4,\s*ENCRYPTED/u;

/** The private-key blocks of `text` a parser reads only with a passphrase. */
export const codexEncryptedPemBlocks = (text: string): readonly string[] => (text.match(PEM_PRIVATE_KEY) ?? []).filter((block) => PEM_ENCRYPTED.test(block));

/** Each form as a converting tool prints it, its final line feed included; the text without it is that form's reading. */
function keyForms(key: KeyObject): string[] {
  const traditional = key.asymmetricKeyType === 'rsa' ? 'pkcs1' : key.asymmetricKeyType === 'ec' ? 'sec1' : undefined;
  return (['pkcs8', traditional] as const).flatMap((type) => {
    if (type === undefined) return [];
    try {
      return [String(key.export({ format: 'pem', type }))];
    } catch {
      return [];
    }
  });
}

/** A decrypted key as the worker exports it, PKCS#8 with its final line feed, and its traditional form. */
export function codexDecryptedKeyForms(pkcs8: string): readonly string[] {
  return [pkcs8, ...derivedPemForms(pkcs8).filter((form) => form !== pkcs8)];
}

/**
 * Each private-key block of a PEM file and its derived forms: all a library takes from a file that may also hold
 * certificates, public keys or a PKCS#12 export's bag attributes. Those are public and never learned.
 */
export const codexPemPrivateKeys = (text: string): readonly string[] =>
  (text.match(PEM_PRIVATE_KEY) ?? []).flatMap((block) => [block, ...derivedPemForms(block)]);

/** A file holding only one private block also has its exact final line terminator protected. */
export function codexPemFileKeys(text: string): readonly string[] {
  const forms = codexPemPrivateKeys(text);
  const block = forms[0];
  if (block === undefined || !text.startsWith(block) || !/^[\r\n]+$/u.test(text.slice(block.length))) return forms;
  return [text, ...forms.slice(1).filter((form) => form !== block)];
}

/** google-auth's `_KEY_REGEX`, a private-key block with its optional line ending. */
const GOOGLE_PEM_KEY = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]+?-----END [A-Z ]*PRIVATE KEY-----\r?\n?/gu;

/**
 * The key a Google route uses, with its derived forms: `single`, google-auth's `_extract_private_key`, which accepts
 * exactly one block; `first`, the key path handed to `ssl.load_cert_chain`, whose PEM reader loads the first block.
 */
export function codexGooglePemFileKey(text: string, rule: 'single' | 'first' = 'single'): readonly string[] {
  const blocks = text.match(GOOGLE_PEM_KEY);
  const block = rule === 'first' || blocks?.length === 1 ? blocks?.[0] : undefined;
  return block === undefined ? [] : [block, ...derivedPemForms(block).filter((form) => form !== block)];
}

/**
 * A Google Cloud credential file by its `type`'s classified fields: a key's `private_key`, a user's `client_secret`
 * and `refresh_token`, an external account user's stored `token`, an external account's `client_secret`, and an
 * impersonated service account's supported source credential. A type google-auth's writers do not
 * produce fails closed but for the type itself.
 */
export const codexGoogleSecrets = (file: unknown): readonly CodexStoreString[] => codexGoogleCredentialSecrets(file);
