// ------------------------------------------------------------------------------------------------
//                aws.ts - Every credential the AWS stores hold that Amazon Bedrock's bundled SDK reads (item 6) - Dependencies: awsFiles, boundedFile
// ------------------------------------------------------------------------------------------------

import { join, resolve } from 'node:path';

import { listOpenCodeDirectoryBounded, readOpenCodeFileBounded } from '../boundedFile.js';
import { openCodeAwsFiles, openCodeAwsHome } from './awsFiles.js';
import { OPENCODE_CREDENTIAL_SOURCES, type OpenCodeCredentialObservation } from '../credentialSources.js';
import { openCodeUrlQueryEntries } from '../credentialUrls.js';
import { openCodeJsonParsed, openCodeJsonRecord as record, openCodeJsonWritten, openCodeWithJsonSpellings, type OpenCodeJson as Json } from './json.js';
import { OPENCODE_AMBIENT_CACHE_FILES, OPENCODE_AMBIENT_FILE_BYTES, type OpenCodeAmbientCredentials, type OpenCodeAmbientLaunch } from './types.js';

/** A profile's static keys, as `@aws-sdk/credential-provider-ini` reads them. */
const STATIC_KEYS = OPENCODE_CREDENTIAL_SOURCES.awsProfile.names;
/** A profile's keys by which the SDK derives keys when it runs: assume-role, `credential_process`, SSO, a login session, web identity. */
const DERIVING_KEYS = ['role_arn', 'credential_process', 'sso_start_url', 'sso_account_id', 'sso_session', 'sso_region', 'sso_role_name',
  'login_session', 'web_identity_token_file'];

const strings = (...values: unknown[]) => values.filter((value): value is string => typeof value === 'string');

/**
 * What the bundled SDK sends for a cached token field it accepts (it rejects only `undefined`): the SSO access token in
 * Smithy's header serializer (`String()` of a number or boolean, indented JSON of an array or object), the refresh
 * fields in SSO OIDC's JSON body (`JSON.stringify` of the member). Smithy omits a `null` member.
 */
function sentToken(value: unknown, body: boolean): string | undefined {
  if (typeof value === 'string' || value === null || value === undefined) return typeof value === 'string' ? value : undefined;
  return typeof value === 'object' ? JSON.stringify(value, null, body ? undefined : 2) : String(value);
}

/**
 * For a server the provider launched, every credential the AWS stores hold, whichever profile a Bedrock route would
 * select: each section's static keys in the shared config and credentials files (`awsFiles.ts`), every token in
 * the SSO cache (`~/.aws/sso/cache`) and the login cache (`AWS_LOGIN_CACHE_DIRECTORY` against OpenCode's working
 * directory, else `~/.aws/login/cache`), also as each cache file writes it (a DPoP key's escaped newlines), each web
 * identity token file a profile or the environment names, and the container's authorization token file. Once OpenCode can
 * use a Bedrock provider (`inUse`), the keys the SDK derives when it runs are untraced: from a deriving profile, from
 * the web identity or container source the environment configures, and from instance metadata unless
 * `AWS_EC2_METADATA_DISABLED` is set.
 */
export async function openCodeAwsCredentials(launch: OpenCodeAmbientLaunch, inUse: boolean): Promise<OpenCodeAmbientCredentials> {
  const { env, cwd } = launch;
  const files = await openCodeAwsFiles(launch);
  let { untraced, unread } = files;
  const texts: string[] = [];
  const read = async (path: string, encoding: 'ascii' | 'utf8' = 'utf8') => {
    const found = await readOpenCodeFileBounded(path, OPENCODE_AMBIENT_FILE_BYTES, launch.signal,
      { encoding: encoding === 'ascii' ? 'latin1' : 'utf8' });
    if (found.kind === 'unread') unread += 1;
    if (found.kind !== 'text') return undefined;
    return encoding === 'ascii' ? Buffer.from(found.text, 'latin1').toString('ascii') : found.text;
  };
  const cached = async (directory: string | undefined): Promise<readonly Json[]> => {
    if (directory === undefined) {
      untraced += 1;
      return [];
    }
    const entries = await listOpenCodeDirectoryBounded(directory, launch.signal);
    if (entries === undefined) unread += 1;
    const names = (entries ?? []).filter((entry) => entry.name.endsWith('.json')).map((entry) => join(directory, entry.name));
    if (names.length > OPENCODE_AMBIENT_CACHE_FILES) untraced += 1;
    const tokens = await Promise.all(names.slice(0, OPENCODE_AMBIENT_CACHE_FILES).map(async (path) => {
      const text = await read(path);
      if (text !== undefined) texts.push(text);
      return record(openCodeJsonParsed(text));
    }));
    return tokens.filter((token): token is Json => token !== undefined);
  };
  const observations: OpenCodeCredentialObservation[] = files.sections.flatMap((section) => STATIC_KEYS.map((key) =>
    ({ source: 'awsProfile', value: section[key] })));
  for (const section of files.sections) observations.push(...openCodeUrlQueryEntries('configuredUrlQuery', section.sso_start_url));
  observations.push(...openCodeUrlQueryEntries('rawUrlQuery', env.AWS_CONTAINER_CREDENTIALS_FULL_URI));
  const webIdentity = strings(...files.sections.map((section) => section.web_identity_token_file), env.AWS_WEB_IDENTITY_TOKEN_FILE);
  const tokenFiles = [
    ...[...new Set(webIdentity)].map((path) => ({ path, encoding: 'ascii' as const })),
    ...strings(env.AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE).map((path) => ({ path, encoding: 'utf8' as const })),
  ];
  for (const { path, encoding } of tokenFiles) {
    const value = await read(resolve(cwd, path), encoding);
    if (encoding === 'utf8' && value?.includes('\r\n')) continue;
    observations.push({ source: 'awsTokenFile', value });
  }
  const home = openCodeAwsHome(env);
  for (const token of await cached(home && join(home, '.aws', 'sso', 'cache'))) {
    observations.push(...['accessToken', 'refreshToken', 'clientSecret']
      .flatMap((field) => [sentToken(token[field], field !== 'accessToken'), ...openCodeJsonWritten(token[field], texts)])
      .map((value): OpenCodeCredentialObservation => ({ source: 'awsCache', value })));
  }
  const login = env.AWS_LOGIN_CACHE_DIRECTORY ? resolve(cwd, env.AWS_LOGIN_CACHE_DIRECTORY) : home && join(home, '.aws', 'login', 'cache');
  for (const token of await cached(login)) {
    const access = record(token.accessToken);
    for (const value of [access?.accessKeyId, access?.secretAccessKey, access?.sessionToken, token.refreshToken, token.dpopKey]) {
      observations.push({ source: 'awsCache', value });
    }
  }
  if (inUse) {
    const derives = files.sections.some((section) => DERIVING_KEYS.some((key) => typeof section[key] === 'string'))
      || Boolean(env.AWS_WEB_IDENTITY_TOKEN_FILE || env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI || env.AWS_CONTAINER_CREDENTIALS_FULL_URI);
    const metadata = !env.AWS_EC2_METADATA_DISABLED || env.AWS_EC2_METADATA_DISABLED === 'false';
    untraced += Number(derives) + Number(metadata);
  }
  return { observations: openCodeWithJsonSpellings(observations, texts), untraced, unread };
}
