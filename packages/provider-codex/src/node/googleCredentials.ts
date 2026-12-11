// ------------------------------------------------------------------------------------------------
//                googleCredentials.ts - Every credential the Google Cloud files Codex hands to gcloud hold, as Google's library reads them - Dependencies: credentialNames, pluginServers, storeFields, storePaths
// ------------------------------------------------------------------------------------------------

import { readdir, realpath } from 'node:fs/promises';
import { delimiter, dirname, join } from 'node:path';

import { codexGoogleSubjectText, codexNativeText, codexPythonFormSpelling } from './credentialSpellings.js';
import { codexHeaderSecrets, codexStoredValue, type CodexSchemePair, type CodexStoredValue } from './credentialValues.js';
import {
  googleAccountAccepted, googleExecutableTokenField, googleRecord, selectGoogleCredentialSource, type GoogleCredentialSource,
} from './googleCredentialSource.js';
import { googleAccountText, googleConvertedText, googleFormField } from './googleCredentialText.js';
import { codexAbortable, readCodexFileBytes, readCodexPythonJsonFile, readCodexTextFile } from './pluginServers.js';
import { parsePythonProperties } from './pythonConfigParser.js';
import {
  codexFieldSpelling, codexGooglePemFileKey, codexGoogleSecrets, codexJsonValues, codexStoreSpelling, type CodexStoreLiterals,
} from './storeFields.js';
import { codexGoogleImpersonationSource, codexStoreString, type CodexStoreString } from './storeSchemas.js';
import { codexPythonOpenPath } from './storePaths.js';

type Env = Readonly<Record<string, string | undefined>>;
type KeyRule = 'single' | 'first';

/** gcloud's named configurations the provider reads, at most, and the PATH entries it searches for gcloud. */
const MAX_CONFIGURATIONS = 64;
const MAX_PATH_ENTRIES = 64;
/** google-auth 2.63.1's workload credential bundle on GKE, read when no certificate config is found. */
export const CODEX_GKE_CREDENTIAL_BUNDLE = '/var/run/secrets/workload-spiffe-credentials/x509.credential-bundle.private-key.pem';

const record = (value: unknown) => googleRecord(value) ?? {};
const present = (value: unknown): value is string => typeof value === 'string' && value.length !== 0 && !value.includes('\0');

export interface CodexGoogleCredentials {
  /** The secrets the files hold, raw: each is learned whole whatever its shape. */
  readonly values: readonly CodexStoredValue[];
  /** What an external account's `headers` hold, configured text where reference syntax is a reference. */
  readonly configured: readonly CodexStoredValue[];
  /** Each external account header a header rule read a scheme in, with the token it read. */
  readonly schemes: readonly CodexSchemePair[];
  /** Whether a file was there that the provider could not read or parse. */
  readonly unread: boolean;
  /** Whether a SecureConnect certificate command mints the mTLS key, which only gcloud sees. */
  readonly secureConnect: boolean;
}

/**
 * Every Google Cloud credential file Codex may hand to `gcloud`, and every file it names, learned whole: each
 * provider's `credential_file`, `GOOGLE_APPLICATION_CREDENTIALS`, gcloud's application-default file and a credential
 * file override. From each, the key, user and impersonated-source secrets; an external account's subject token file
 * (in JSON format, only the configured subject field), a URL supplier's headers, an executable supplier's selected
 * cache token, and the single private-key block a certificate supplier selects. The certificate config is the source's, else
 * the environment-selected config or gcloud's. The default gcloud config is the fallback for a config with no
 * workload entry. When the selected default config is absent, the GKE credential bundle is the fallback; gcloud's named configurations and its installation's
 * `properties` file, when a provider runs gcloud, give a proxy password and an access token file. Paths resolve as
 * gcloud opens them, from `cwd`.
 */
export async function readCodexGoogleCredentials(env: Env, configured: readonly string[], cwd: string | undefined, signal: AbortSignal,
  options: Readonly<{ runsGcloud: boolean; gkeBundle?: string }> = { runsGcloud: false }): Promise<CodexGoogleCredentials> {
  const values: CodexStoredValue[] = [];
  const headerText: CodexStoredValue[] = [];
  const schemes: CodexSchemePair[] = [];
  let unread = false;
  const read = <T>(work: Promise<T>) => work.catch((error: unknown) => {
    if (signal.aborted) throw error;
    unread = true;
    return undefined;
  });
  const at = (path: string) => codexPythonOpenPath(path, cwd);
  const text = async (path: unknown) => present(path) ? read(readCodexTextFile(at(path), signal)) : undefined;
  const json = async (path: string) => {
    const literals: CodexStoreLiterals = new WeakMap();
    return { file: record(await read(readCodexPythonJsonFile(at(path), signal, literals))), literals };
  };
  const gcloud = present(env.CLOUDSDK_CONFIG) ? at(env.CLOUDSDK_CONFIG) : join(env.HOME ?? '', '.config', 'gcloud');
  const learnKey = (found: string, rule: KeyRule) => {
    const keys = codexGooglePemFileKey(found, rule);
    if (keys.length === 0) unread = true;
    values.push(...keys.map((value) => codexStoredValue(codexNativeText('googlePrivateKey', value))));
  };
  // _get_cert_config_path applies expanduser to the certificate config path, not the subject or key filename.
  const certificatePath = (location: string) => at(location === '~' || location.startsWith('~/')
    ? (env.HOME ?? '') + location.slice(1) : location);
  const certificateKey = async (location: string, rule: KeyRule): Promise<'missing' | 'no-workload' | 'handled'> => {
    let config: unknown;
    try {
      config = await readCodexPythonJsonFile(certificatePath(location), signal);
    } catch (error) {
      if (signal.aborted) throw error;
      unread = true;
      return 'handled';
    }
    if (config === undefined) return 'missing';
    const configs = googleRecord(record(config).cert_configs);
    if (configs === undefined) { unread = true; return 'handled'; }
    if (!Object.hasOwn(configs, 'workload')) return 'no-workload';
    const workload = record(configs.workload);
    if (present(workload.cert_path) && present(workload.key_path)) {
      const chain = await read(readCodexFileBytes(at(workload.cert_path), signal));
      if (chain !== undefined && validGoogleCertificateChain(chain.toString('latin1'))) {
        const key = await text(workload.key_path);
        if (key !== undefined) learnKey(key, rule);
        else unread = true;
      } else unread = true;
    } else unread = true;
    return 'handled';
  };
  const preferredCertificate = [env.GOOGLE_API_CERTIFICATE_CONFIG, env.CLOUDSDK_CONTEXT_AWARE_CERTIFICATE_CONFIG_FILE_PATH].find(present);
  const homeCertificate = join(gcloud, 'certificate_config.json');
  /** `_get_workload_cert_and_key_paths(None)`: the selected config, else gcloud's when the selected one has no workload. */
  const defaultCertificateKey = async (rule: KeyRule) => {
    const primary = await certificateKey(preferredCertificate ?? homeCertificate, rule);
    if (primary === 'no-workload' && preferredCertificate !== undefined &&
        certificatePath(preferredCertificate) !== certificatePath(homeCertificate)) await certificateKey(homeCertificate, rule);
    return primary;
  };

  // gcloud's named configurations, and its installation's properties: a proxy password, a credential file override,
  // an access token file.
  const overrides = [env.CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE];
  const tokenFiles = [env.CLOUDSDK_AUTH_ACCESS_TOKEN_FILE];
  const learnProperties = (found: ReturnType<typeof parsePythonProperties>) => {
    if (found === undefined) { unread = true; return; }
    const password = found('proxy', 'password');
    if (password) values.push(codexStoredValue(codexNativeText('gcloudProxy', password)));
    overrides.push(found('auth', 'credential_file_override'));
    tokenFiles.push(found('auth', 'access_token_file'));
  };
  const configurations = join(gcloud, 'configurations');
  const names = await codexAbortable(readdir(configurations), signal).catch((error: unknown) => {
    if (signal.aborted) throw error;
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') unread = true;
    return [] as string[];
  });
  const named = names.filter((name) => name.startsWith('config_')).sort();
  if (named.length > MAX_CONFIGURATIONS) unread = true;
  for (const name of named.slice(0, MAX_CONFIGURATIONS)) learnProperties(parsePythonProperties(await text(join(configurations, name)) ?? ''));
  for (const directory of options.runsGcloud ? (env.PATH ?? '').split(delimiter).filter(Boolean).slice(0, MAX_PATH_ENTRIES) : []) {
    const installed = await realpath(join(directory, 'gcloud')).catch(() => undefined);
    if (installed === undefined) continue;
    learnProperties(parsePythonProperties(await text(join(dirname(dirname(installed)), 'properties')) ?? ''));
    break;
  }
  for (const file of new Set(tokenFiles.filter(present))) {
    const token = await text(file);
    if (token !== undefined) values.push(codexStoredValue(codexNativeText('gcloudAccessToken', token)));
  }

  /** A subject token's sent text with its form spelling, the STS exchange's `urlencode`, and the file's own spelling of it. */
  const learnSubject = (key: 'googleSubjectJson' | 'googleExecutable', strings: readonly CodexStoreString[], owner: object, field: string,
    literals: CodexStoreLiterals) => {
    const converted = googleConvertedText(owner, field);
    unread ||= converted.untraced;
    values.push(...codexJsonValues(key, [...strings, ...converted.sent], literals, () => true), ...codexJsonValues(key, converted.written, literals));
  };

  const learnSource = async (source: GoogleCredentialSource | undefined, literals: CodexStoreLiterals) => {
    switch (source?.kind) {
      case 'text': {
        const subject = await text(source.path);
        if (subject) values.push(codexStoredValue(codexPythonFormSpelling(codexGoogleSubjectText(subject))));
        break;
      }
      case 'json': {
        const subjectLiterals: CodexStoreLiterals = new WeakMap();
        const parsed = await read(readCodexPythonJsonFile(at(source.path), signal, subjectLiterals));
        const owner = googleRecord(parsed) ?? (Array.isArray(parsed) ? parsed : undefined);
        const field = googleSubjectField(owner, source.field, source.index);
        if (owner !== undefined && field !== undefined) {
          const token = Object.getOwnPropertyDescriptor(owner, field)?.value as unknown;
          learnSubject('googleSubjectJson', typeof token === 'string' && token !== '' ? [{ owner, name: field, text: token }] : [], owner, field, subjectLiterals);
        }
        break;
      }
      case 'url':
        for (const [name, value] of Object.entries(source.headers)) {
          if (typeof value !== 'string') continue;
          const headers = codexHeaderSecrets(name, codexStoreSpelling('googleHeader', value, codexFieldSpelling(literals, source.headers, name)));
          headerText.push(...headers.values);
          schemes.push(...headers.schemes);
        }
        break;
      case 'executable': {
        const response = await json(source.path);
        const field = googleExecutableTokenField(response.file, Date.now() / 1000);
        if (field !== undefined) learnSubject('googleExecutable', codexStoreString(response.file, field), response.file, field, response.literals);
        break;
      }
      case 'certificate':
        // The identity pool hands the key path to the TLS stack, after reading the chain (`_get_cert_bytes`).
        if (source.path !== undefined) await certificateKey(source.path, 'first');
        else await defaultCertificateKey('first');
        break;
    }
  };
  const files = [...configured, env.GOOGLE_APPLICATION_CREDENTIALS, join(gcloud, 'application_default_credentials.json'), ...overrides];
  for (const path of new Set(files.filter(present).map(at))) {
    const { file, literals } = await json(path);
    if (file.type === 'impersonated_service_account' && codexGoogleImpersonationSource(file.source_credentials) === undefined) {
      unread = true;
      continue;
    }
    // A record google-auth's constructor refuses holds no credential it uses.
    const source = selectGoogleCredentialSource(file, env.GOOGLE_EXTERNAL_ACCOUNT_ALLOW_EXECUTABLES === '1');
    if (source === 'rejected' || !googleAccountAccepted(file)) continue;
    const accounts = [file, ...file.type === 'impersonated_service_account' ? [record(file.source_credentials)] : []].map(googleAccountText);
    unread ||= accounts.some(({ untraced }) => untraced);
    values.push(
      ...codexJsonValues('googleAccount', [...codexGoogleSecrets(file), ...accounts.flatMap(({ sent }) => sent)], literals, googleFormField),
      ...codexJsonValues('googleAccount', accounts.flatMap(({ written, basic }) => [...written, ...basic]), literals),
    );
    await learnSource(source, literals);
  }
  const primary = await defaultCertificateKey('single');
  if (primary === 'missing') {
    const bundle = await text(options.gkeBundle ?? CODEX_GKE_CREDENTIAL_BUNDLE);
    if (bundle !== undefined) {
      if (validGoogleCertificateChain(bundle)) learnKey(bundle, 'single');
      else unread = true;
    }
  }
  const metadata = record(await read(readCodexPythonJsonFile(join(env.HOME ?? '', '.secureConnect', 'context_aware_metadata.json'), signal)));
  const secureConnect = metadata.cert_provider_command !== undefined && metadata.cert_provider_command !== null;
  return { values, configured: headerText, schemes, unread, secureConnect };
}

/** google-auth rejects an incomplete PEM chain before opening the private-key file. */
function validGoogleCertificateChain(text: string): boolean {
  const blocks = [...text.matchAll(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----\r?\n?/gu)];
  const begins = [...text.matchAll(/-----BEGIN CERTIFICATE-----/gu)].length;
  const ends = [...text.matchAll(/-----END CERTIFICATE-----/gu)].length;
  return blocks.length > 0 && blocks.length === begins && blocks.length === ends;
}

/** Python indexes dictionaries by exact names and lists by integer indexes, including negative indexes. */
function googleSubjectField(owner: object | undefined, field: unknown, index: number | undefined): string | undefined {
  if (!Array.isArray(owner)) return typeof field === 'string' ? field : undefined;
  return index === undefined ? undefined : String(index < 0 ? owner.length + index : index);
}
