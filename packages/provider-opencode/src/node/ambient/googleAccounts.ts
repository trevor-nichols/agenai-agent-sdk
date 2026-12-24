// ------------------------------------------------------------------------------------------------
//                googleAccounts.ts - Which Google client an ADC document makes, validated as google-auth-library validates it (item 6) - Dependencies: json
// ------------------------------------------------------------------------------------------------

import { openCodeJsonRecord as record, type OpenCodeJson as Json } from './json.js';

/** How deep `source_credentials` nest before the rest is untraced: the library follows any depth, a real chain one or two. */
const SOURCE_DEPTH = 8;

/** `originalOrCamelOptions`: a key as written, else its camelCase form, as `google-auth-library` reads a credential source. */
const option = (value: Json | undefined, key: string): unknown => value?.[key] ?? value?.[key.replace(/_([^_])/gu, (_, letter: string) => letter.toUpperCase())];

export function openCodeGoogleOptionValue<T extends string | number>(convert: (value: unknown) => T, value: unknown): T | undefined {
  try {
    return convert(value);
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    // JSON objects can shadow the methods JavaScript uses for coercion.
    return undefined;
  }
}
const optionValue = openCodeGoogleOptionValue;

export type OpenCodeGoogleSubject =
  | { readonly kind: 'programmatic' }
  | { readonly kind: 'aws'; readonly urls: readonly unknown[] }
  | { readonly kind: 'executable'; readonly output: unknown }
  | { readonly kind: 'file'; readonly path: unknown; readonly field: unknown }
  | { readonly kind: 'url'; readonly url: unknown; readonly headers: unknown }
  | { readonly kind: 'certificate'; readonly location: unknown };

/** ExternalAccountClient.fromJSON dispatches on the original snake-case source before its clients resolve aliases. */
function externalSubject(credential: Json): OpenCodeGoogleSubject | undefined {
  const audience = option(credential, 'audience');
  const universe = optionValue(String, option(credential, 'universe_domain') ?? 'googleapis.com');
  const resource = option(credential, 'cloud_resource_manager_url') || (universe !== undefined
    ? `https://cloudresourcemanager.${universe}/v1/projects/` : '');
  const resourceUrl = optionValue(String, resource);
  // BaseExternalAccountClient constructs the resource manager URL and checks its audience before supplier construction.
  if (resourceUrl === undefined) return;
  try {
    new URL(resourceUrl);
  } catch {
    return;
  }
  if (typeof audience !== 'string' || (option(credential, 'workforce_pool_user_project')
    && !/\/\/iam\.googleapis\.com\/locations\/[^/]+\/workforcePools\/[^/]+\/providers\/.+/u.test(audience))) return;
  const original = record(credential.credential_source);
  const sourceValue = option(credential, 'credential_source');
  const source = record(sourceValue);
  if (original?.environment_id) {
    const version = typeof original.environment_id === 'string' ? /^aws(\d+)$/u.exec(original.environment_id)?.[1] : undefined;
    const verification = option(source, 'regional_cred_verification_url');
    if (option(credential, 'aws_security_credentials_supplier') || Number(version) !== 1 || !verification) return;
    return { kind: 'aws', urls: [option(source, 'region_url'), option(source, 'url'), option(source, 'imdsv2_session_token_url'), verification] };
  }
  if (original?.executable) {
    const executable = record(original.executable);
    const timeout = executable?.timeout_millis === undefined ? 30_000 : executable.timeout_millis;
    const duration = optionValue(Number, timeout);
    if (typeof executable?.command !== 'string' || !executable.command || duration === undefined
      || duration < 5_000 || duration > 120_000 || !/(?:[^\s"]+|"[^"]*")+/u.test(executable.command) || !timeout) return;
    return { kind: 'executable', output: executable.output_file };
  }

  const supplier = option(credential, 'subject_token_supplier');
  if (supplier) return sourceValue ? undefined : { kind: 'programmatic' };
  const format = record(option(source, 'format'));
  const type = option(format, 'type') || 'text';
  const field = option(format, 'subject_token_field_name');
  if ((type !== 'json' && type !== 'text') || (type === 'json' && !field)) return;
  const file = option(source, 'file');
  const url = option(source, 'url');
  const certificate = option(source, 'certificate');
  if ((file && url) || (file && certificate) || (url && certificate)) return;
  if (file) return { kind: 'file', path: file, field: type === 'json' ? field : undefined };
  if (url) return { kind: 'url', url, headers: option(source, 'headers') };
  const configuration = record(certificate);
  const location = configuration?.certificate_config_location;
  if (configuration && Boolean(location) !== Boolean(configuration.use_default_certificate_config)) return { kind: 'certificate', location };
}

export function openCodeGoogleCachedSubject(response: Json | undefined): unknown {
  // PluggableAuthHandler/Client requires a successful supported response with a live expiry for output_file.
  if (!response?.version || !response.success || !response.expiration_time) return;
  const version = optionValue(Number, response.version);
  const expiration = optionValue(Number, response.expiration_time);
  if (version === undefined || version > 1 || expiration === undefined || expiration < Math.round(Date.now() / 1000)) return;
  switch (response.token_type) {
    case 'urn:ietf:params:oauth:token-type:saml2': return response.saml_response;
    case 'urn:ietf:params:oauth:token-type:id_token':
    case 'urn:ietf:params:oauth:token-type:jwt': return response.id_token;
    default: return undefined;
  }
}

export type OpenCodeGoogleRoute =
  | Readonly<{ kind: 'user'; secret: unknown; refresh: unknown }>
  | Readonly<{ kind: 'externalUser'; id: unknown; secret: unknown; refresh: unknown; url: unknown }>
  | Readonly<{ kind: 'external'; id: unknown; secret: unknown; urls: readonly unknown[]; subject: OpenCodeGoogleSubject }>
  | Readonly<{ kind: 'jwt'; key: unknown }>;
type Account = Readonly<{ route: OpenCodeGoogleRoute; universe: unknown }> | 'untraced';

/** AuthClient installs interceptors on a supplied transporter unless that option is disabled.
 * A JSON value cannot provide the callable interceptors. OAuth and JWT fallback get fresh options. */
function acceptsTransporter(credential: Json): boolean {
  return credential.transporter == null || credential.useAuthRequestParameters === false;
}

/** Construct the complete client route before following any supplier. Impersonation constructs
 * its source first, then checks its target and its own client options. */
export function openCodeGoogleAccountRoute(credential: Json | undefined, depth = 0): Account | undefined {
  if (!credential) return undefined;
  if (depth >= SOURCE_DEPTH) return 'untraced';
  const defaultUniverse = 'googleapis.com';
  switch (credential.type) {
    case 'authorized_user':
      if (credential.client_id && credential.client_secret && credential.refresh_token) {
        return { universe: credential.universe_domain || defaultUniverse,
          route: { kind: 'user', secret: credential.client_secret, refresh: credential.refresh_token } };
      }
      return undefined;
    case 'external_account_authorized_user': {
      if (!acceptsTransporter(credential)) return undefined;
      const url = credential.token_url;
      const universe = option(credential, 'universe_domain') ?? defaultUniverse;
      if (url == null && optionValue(String, universe) === undefined) return undefined;
      return { universe, route: { kind: 'externalUser', id: credential.client_id, secret: credential.client_secret,
        refresh: credential.refresh_token, url } };
    }
    case 'impersonated_service_account': {
      const url = credential.service_account_impersonation_url;
      if (!url) return undefined;
      const source = openCodeGoogleAccountRoute(record(credential.source_credentials), depth + 1);
      if (!source || (typeof url === 'string' && url.length > 256)) return undefined;
      const target = optionValue(String, url);
      if (!target || !/[^/]+:(?:generateAccessToken|generateIdToken)$/u.test(target) || !acceptsTransporter(credential)) return undefined;
      if (source === 'untraced') return source;
      const universe = option(credential, 'universe_domain') || source.universe;
      if (universe !== source.universe || (credential.endpoint == null && optionValue(String, universe) === undefined)) return undefined;
      return source;
    }
    case 'external_account': {
      if (!acceptsTransporter(credential)) return undefined;
      const subject = externalSubject(credential);
      if (!subject) return undefined;
      return { universe: option(credential, 'universe_domain') ?? defaultUniverse,
        route: { kind: 'external', subject, id: option(credential, 'client_id'), secret: option(credential, 'client_secret'),
          urls: [option(credential, 'token_url'), option(credential, 'service_account_impersonation_url'),
            option(credential, 'cloud_resource_manager_url')] } };
    }
    case 'gdch_service_account':
      // GdchClient.fromJSON checks the version strictly but accepts truthy fields including a numeric project.
      if (credential.format_version === '1' && credential.project && credential.private_key_id
        && credential.private_key && credential.name && credential.token_uri) {
        return { universe: credential.universe_domain || defaultUniverse, route: { kind: 'jwt', key: credential.private_key } };
      }
      return undefined;
    default:
      if (credential.client_email && credential.private_key) {
        return { universe: credential.universe_domain || defaultUniverse, route: { kind: 'jwt', key: credential.private_key } };
      }
      return undefined;
  }
}
