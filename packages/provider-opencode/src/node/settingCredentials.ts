// ------------------------------------------------------------------------------------------------
//                settingCredentials.ts - The settings OpenCode's own provider loaders read as credentials (item 6) - Dependencies: configurationDocuments
// ------------------------------------------------------------------------------------------------

import type { OpenCodeConfigurationJson as Json } from './configurationDocuments.js';

const record = (value: unknown): Json | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Json : undefined;
const records = (value: unknown): readonly Json[] => (Array.isArray(value) ? value as unknown[] : Object.values(record(value) ?? {}))
  .flatMap((entry): Json[] => {
    const found = record(entry);
    return found ? [found] : [];
  });

/**
 * Inside a provider's, model's or variant's settings, which OpenCode interprets itself, the fields OpenCode 2.2.5's own
 * code reads as credentials, at any length (`tests/support/settingCredentials.json`, checked against its binary): each
 * provider loader's `apiKey`, Anthropic's `authToken`, Google Vertex's `accessToken`; Amazon Bedrock's `bearerToken`,
 * taken as `apiKey`, and its signing credentials `accessKeyId`, `secretAccessKey` and `sessionToken`, at the top level
 * or under `credentials`; and a TLS key and passphrase (`network.md`). Every other key (`token`, `clientSecret` on an
 * openai-compatible provider) OpenCode passes on unread.
 */
export const OPENCODE_SETTING_CREDENTIALS = Object.freeze(['apiKey', 'accessToken', 'authToken', 'bearerToken', 'accessKeyId',
  'secretAccessKey', 'sessionToken', 'credentials/accessKeyId', 'credentials/secretAccessKey', 'credentials/sessionToken', 'tls/key', 'tls/passphrase']);
/** Settings maps every value of which OpenCode sends as a credential: OpenRouter's `api_keys`, as `X-Provider-API-Keys`. */
export const OPENCODE_SETTING_CREDENTIAL_MAPS = Object.freeze(['api_keys']);

const at = (settings: Json, path: string): unknown => path.split('/').reduce<unknown>((value, key) => record(value)?.[key], settings);

/**
 * Every settings object a document gives OpenCode's providers: each provider's, model's and variant's, as written
 * (`options`, and a 1.x variant's own fields) and as OpenCode 2 reports them (`settings`).
 */
function settingsOf(document: Json): readonly Json[] {
  const layers = (value: Json) => records([value.options, value.settings]);
  return [...records(document.providers), ...records(document.provider)].flatMap((provider) => [...layers(provider),
    ...records(provider.models).flatMap((model) => [...layers(model), ...records(model.variants).flatMap((variant) => [variant, ...layers(variant)])])]);
}

/** The values a document holds in those credential fields and maps. */
export function openCodeSettingCredentials(document: Json): readonly unknown[] {
  return settingsOf(document).flatMap((settings) => [...OPENCODE_SETTING_CREDENTIALS.map((path) => at(settings, path)),
    ...OPENCODE_SETTING_CREDENTIAL_MAPS.flatMap((map) => Object.values(record(settings[map]) ?? {}))]);
}

/**
 * The keys OpenCode reports it sends: the same fields in the settings of each provider its providers answer
 * (`GET /api/provider`, `data`) lists, its models' included.
 */
export function openCodeReportedSettingCredentials(answer: unknown): readonly string[] {
  const providers = Array.isArray(record(answer)?.data) ? (record(answer)!.data as unknown[]) : [];
  return openCodeSettingCredentials({ providers: providers.flatMap((provider) => (record(provider) ? [record(provider)!] : [])) })
    .filter((value): value is string => typeof value === 'string');
}

const credentialPaths = OPENCODE_SETTING_CREDENTIALS.map((field) => field.split('/'));

/** Describe each layer by its structural segments. User-defined member names never split into more segments. */
export function openCodeSettingCredentialPosition(path: readonly (string | number)[]): boolean {
  if ((path[0] !== 'provider' && path[0] !== 'providers') || typeof path[1] !== 'string') return false;
  let at = 2;
  if (path[at] === 'models') {
    if (typeof path[at + 1] !== 'string') return false;
    at += 2;
    if (path[at] === 'variants') {
      if (path[at + 1] === undefined) return false;
      at += 2;
    }
  }
  const layer = path[at];
  if (layer === 'settings' || layer === 'options') at += 1;
  else if (at !== 6) return false;
  const field = path.slice(at);
  return (field.length === 2 && typeof field[1] === 'string' && field[0] === 'api_keys')
    || credentialPaths.some((expected) => field.length === expected.length && expected.every((name, index) => name === field[index]));
}
