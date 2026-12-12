import { pythonIndex, pythonTruthy } from './pythonJson.js';
import { pythonStrptimeSeconds } from './pythonStrings.js';

type RecordValue = Readonly<Record<string, unknown>>;

export function googleRecord(value: unknown): RecordValue | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : undefined;
}

export type GoogleCredentialSource =
  | { kind: 'text'; path: string }
  | { kind: 'json'; path: string; field: unknown; index?: number }
  | { kind: 'url'; headers: RecordValue }
  | { kind: 'executable'; path: string }
  | { kind: 'certificate'; path?: string };

const AWS_TOKEN = 'urn:ietf:params:aws:token-type:aws4_request';
const JWT_TOKEN = 'urn:ietf:params:oauth:token-type:jwt';
const ID_TOKEN = 'urn:ietf:params:oauth:token-type:id_token';
const SAML_TOKEN = 'urn:ietf:params:oauth:token-type:saml2';
/** external_account.py `is_workforce_pool`, matched from the audience's start. */
const WORKFORCE_POOL = /^\/\/iam\.googleapis\.com\/locations\/[^/]+\/workforcePools\//u;
const AUTHORIZED_USER_KEYS = ['refresh_token', 'client_id', 'client_secret'];

const openPath = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && !value.includes('\0');
const pythonNumber = (value: unknown): number | undefined =>
  typeof value === 'number' || typeof value === 'boolean' ? Number(value) : undefined;

function inTimeoutRange(value: unknown, lower: number, upper: number): boolean {
  if (!pythonTruthy(value)) return true; // The constructor uses its default.
  const number = pythonNumber(value);
  return number !== undefined && !(number < lower || number > upper);
}

/** oauth2/credentials.py `from_authorized_user_info`: its three keys present, and a truthy expiry `strptime` reads. */
export function googleAuthorizedUserAccepted(record: RecordValue): boolean {
  if (!AUTHORIZED_USER_KEYS.every((key) => Object.hasOwn(record, key))) return false;
  const expiry = record.expiry;
  if (!pythonTruthy(expiry)) return true;
  return typeof expiry === 'string' && pythonStrptimeSeconds(expiry.replace(/Z+$/u, '').split('.')[0]!);
}

/**
 * The `from_info` checks the provider replicates for a record `selectGoogleCredentialSource` does not judge: an
 * authorized user, and an impersonated account, whose source is built first and whose URL names the target principal.
 */
export function googleAccountAccepted(record: RecordValue): boolean {
  if (record.type === 'authorized_user') return googleAuthorizedUserAccepted(record);
  if (record.type !== 'impersonated_service_account') return true;
  const source = googleRecord(record.source_credentials);
  if (source?.type === 'authorized_user' && !googleAuthorizedUserAccepted(source)) return false;
  const url = record.service_account_impersonation_url;
  if (typeof url !== 'string') return false;
  const start = url.lastIndexOf('/');
  const end = url.indexOf(':generateAccessToken');
  return start !== -1 && end !== -1 && start <= end;
}

/**
 * external_account.py's constructor, which runs before any supplier is chosen: `str.replace` refuses a non-string
 * universe domain, `re.match` a non-string audience, and a workforce user project needs a workforce pool audience.
 */
function externalAccountAccepted(account: RecordValue): boolean {
  if (Object.hasOwn(account, 'universe_domain') && typeof account.universe_domain !== 'string') return false;
  const audience = pythonTruthy(account.audience) ? account.audience : '';
  return typeof audience === 'string' && (WORKFORCE_POOL.test(audience) || !pythonTruthy(account.workforce_pool_user_project));
}

/**
 * google-auth 2.63.1 _default.py, external_account.py, identity_pool.py and pluggable.py, up to selecting a local
 * source: `rejected` where a constructor raises, so the record holds no credential google-auth uses.
 */
export function selectGoogleCredentialSource(account: RecordValue, allowExecutables: boolean): GoogleCredentialSource | 'rejected' | undefined {
  if (account.type !== 'external_account') return undefined;
  if (!externalAccountAccepted(account)) return 'rejected';
  if (account.subject_token_type === AWS_TOKEN) return undefined;
  const supplied = account.subject_token_supplier != null;
  if (account.credential_source == null) return supplied ? undefined : 'rejected';
  const source = googleRecord(account.credential_source);
  if (source === undefined) return 'rejected';

  if (source.executable != null) {
    const executable = googleRecord(source.executable);
    if (!pythonTruthy(executable) || !pythonTruthy(executable?.command)
      || !inTimeoutRange(executable?.timeout_millis, 5000, 120000)
      || !inTimeoutRange(executable?.interactive_timeout_millis, 30000, 1800000)) return 'rejected';
    return allowExecutables && openPath(executable!.output_file) ? { kind: 'executable', path: executable!.output_file } : undefined;
  }

  // from_info passes the record's own supplier, which identity_pool.py refuses beside a credential source.
  if (supplied || Object.hasOwn(source, 'environment_id') ||
    [source.file, source.url, source.certificate].filter((entry) => entry != null).length !== 1) return 'rejected';

  if (source.certificate != null) {
    const certificate = googleRecord(source.certificate);
    if (certificate === undefined) return 'rejected';
    const location = certificate.certificate_config_location;
    const useDefault = pythonTruthy(certificate.use_default_certificate_config);
    if (pythonTruthy(location) === useDefault) return 'rejected';
    if (useDefault) return { kind: 'certificate' };
    return openPath(location) ? { kind: 'certificate', path: location } : undefined;
  }

  const format = Object.hasOwn(source, 'format') ? googleRecord(source.format) : {};
  if (format === undefined) return 'rejected';
  const type = pythonTruthy(format.type) ? format.type : 'text';
  if (type !== 'text' && (type !== 'json' || format.subject_token_field_name == null)) return 'rejected';
  if (pythonTruthy(source.file)) {
    if (!openPath(source.file)) return undefined;
    if (type === 'text') return { kind: 'text', path: source.file };
    const index = pythonIndex(format, 'subject_token_field_name');
    return { kind: 'json', path: source.file, field: format.subject_token_field_name, ...(index === undefined ? {} : { index }) };
  }
  if (pythonTruthy(source.url)) {
    const headers = googleRecord(source.headers);
    return typeof source.url === 'string' && headers !== undefined ? { kind: 'url', headers } : undefined;
  }
  // A falsy file or URL leaves the certificate supplier, whose trust chain path was never set.
  return 'rejected';
}

/** pluggable.py validates the response before selecting exactly one subject token. */
export function googleExecutableTokenField(response: RecordValue, now: number): 'id_token' | 'saml_response' | undefined {
  const version = pythonNumber(response.version);
  const expiry = pythonNumber(response.expiration_time);
  if (version === undefined || version > 1 || expiry === undefined || expiry < now || !pythonTruthy(response.success)) return undefined;
  if (response.token_type === JWT_TOKEN || response.token_type === ID_TOKEN) return 'id_token';
  if (response.token_type === SAML_TOKEN) return 'saml_response';
  return undefined;
}
