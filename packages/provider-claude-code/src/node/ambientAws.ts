// ------------------------------------------------------------------------------------------------
//                ambientAws.ts - Every AWS credential the shared files and sign-in caches hold, read as Claude Code's AWS SDK reads them
// ------------------------------------------------------------------------------------------------
// Claude Code's bundled AWS SDK, and its own chain when the host manages the provider, find the shared
// config and credentials files at AWS_CONFIG_FILE and AWS_SHARED_CREDENTIALS_FILE, else under `~/.aws`
// (tests/support/releases/2.1.328/ambient-stores.json pins both), and parse them with the SDK's ini loader
// (ambientIni.ts). Every profile in either file is learned, never only the one the chain would select
// (D59): its secret key, its session token and the contents of its web identity token file. So is
// every entry of the SSO caches (`~/.aws/sso/cache`, and the host leg's beside the config file) and of
// the console login cache, and the token files the environment names for web identity and the
// container endpoint. On a route that signs with AWS, each kind of step that mints credentials only
// the network knows (STS for a role or a web identity token, an SSO sign-in, a login's refresh, a
// program, a metadata endpoint) is untraced wherever a profile or a variable configures it.

import { dirname, join, sep } from 'node:path';

import { awsConfigProfiles, parseAwsIni, type AwsProfile } from './ambientIni.js';
import {
  ambientAccountHome, ambientEntries, ambientJsonSecrets, ambientHome, ambientPath, ambientRecord, ambientSecrets, type ClaudeCodeAmbientReader,
} from './ambientReader.js';
import type { ClaudeCodeLearnedValue } from './credentialVariables.js';

/** The SDK's `getHomeDir`. */
function awsHome(env: ClaudeCodeAmbientReader['env'], accountHome?: string): string | undefined {
  if (env.HOME) return env.HOME;
  if (env.USERPROFILE) return env.USERPROFILE;
  if (env.HOMEPATH) return `${env.HOMEDRIVE ?? `C:${sep}`}${env.HOMEPATH}`;
  return accountHome ?? ambientAccountHome();
}

/** Every profile of both shared files, at the paths the variables name and at the home defaults; and the config files read. */
async function sharedProfiles(reader: ClaudeCodeAmbientReader): Promise<{ profiles: AwsProfile[]; configs: string[] }> {
  const { env } = reader;
  const home = awsHome(env, reader.accountHome);
  const at = (path: string) => ambientPath(reader, home && path.startsWith('~/') ? join(home, path.slice(2)) : path);
  const paths = (named: string | undefined, file: string) => [...new Set([named, home && join(home, '.aws', file)].filter((path): path is string => !!path).map(at))];
  const read = async (path: string) => {
    const text = await reader.read(path);
    const parsed = text === undefined ? {} : parseAwsIni(text);
    if (!parsed) reader.onUntraced('ambient:unparsed');
    return parsed ?? {};
  };
  const configs = paths(env.AWS_CONFIG_FILE, 'config');
  const files = [...await Promise.all(configs.map(async (path) => awsConfigProfiles(await read(path)))),
    ...await Promise.all(paths(env.AWS_SHARED_CREDENTIALS_FILE, 'credentials').map(read))];
  return { profiles: files.flatMap((file) => Object.values(file)), configs };
}

const isSso = (profile: AwsProfile) => ['sso_start_url', 'sso_account_id', 'sso_session', 'sso_region', 'sso_role_name'].some((key) => profile[key] !== undefined);

/** The minting steps some profile configures, each the census's untraced site. */
const mintedBy = (profile: AwsProfile): string[] => [
  profile.role_arn !== undefined && profile.web_identity_token_file === undefined ? 'aws:assume_role' : '',
  profile.credential_source === 'EcsContainer' || profile.credential_source === 'Ec2InstanceMetadata' ? 'aws:credential_source' : '',
  profile.web_identity_token_file !== undefined ? 'aws:web_identity' : '',
  profile.credential_process !== undefined ? 'aws:credential_process' : '',
  isSso(profile) ? 'aws:sso' : '',
  profile.login_session ? 'aws:login' : '',
].filter(Boolean);

/**
 * Every AWS credential the stores Claude Code's AWS chains read hold, on any route; `signs` (the route signs with AWS) reports each
 * minting step something configures, and instance metadata where nothing holds static keys and the SDK's default chain (`hostManaged`
 * false: Claude's own host chain asks no metadata service) runs.
 */
export async function claudeCodeAwsCredentials(reader: ClaudeCodeAmbientReader, signs: boolean, hostManaged: boolean): Promise<readonly ClaudeCodeLearnedValue[]> {
  const { env } = reader;
  const { profiles, configs } = await sharedProfiles(reader);
  const learned = profiles.flatMap((profile) => [
    ...ambientSecrets('aws.profile.aws_secret_access_key', profile.aws_secret_access_key),
    ...ambientSecrets('aws.profile.aws_session_token', profile.aws_session_token),
  ]);
  for (const file of [...profiles.map((profile) => profile.web_identity_token_file), env.AWS_WEB_IDENTITY_TOKEN_FILE]) {
    if (file) learned.push(...ambientSecrets('aws.webIdentityTokenFile', await reader.read(ambientPath(reader, file))));
  }
  const containerToken = env.AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE;
  if (containerToken) learned.push(...ambientSecrets('aws.containerAuthorizationTokenFile', await reader.read(ambientPath(reader, containerToken))));
  const home = awsHome(env, reader.accountHome);
  const sso = [home && join(home, '.aws', 'sso', 'cache'), ...configs.map((config) => join(dirname(config), 'sso', 'cache'))].filter((path): path is string => !!path);
  for (const token of await ambientEntries(reader, [...new Set(sso)])) learned.push(...ambientJsonSecrets('aws.sso.accessToken', token, 'accessToken'),
    ...ambientJsonSecrets('aws.sso.refreshToken', token, 'refreshToken'), ...ambientJsonSecrets('aws.sso.clientSecret', token, 'clientSecret'));
  const login = env.AWS_LOGIN_CACHE_DIRECTORY ?? join(ambientHome(env, reader.accountHome) ?? '', '.aws', 'login', 'cache');
  for (const token of await ambientEntries(reader, [login])) {
    const access = ambientRecord(token.accessToken);
    learned.push(...ambientJsonSecrets('aws.login.secretAccessKey', access, 'secretAccessKey'), ...ambientJsonSecrets('aws.login.sessionToken', access, 'sessionToken'),
      ...ambientJsonSecrets('aws.login.refreshToken', token, 'refreshToken'), ...ambientJsonSecrets('aws.login.dpopKey', token, 'dpopKey'));
  }
  if (!signs) return learned;
  const sites = new Set(profiles.flatMap(mintedBy));
  if (env.AWS_WEB_IDENTITY_TOKEN_FILE && env.AWS_ROLE_ARN) sites.add('aws:web_identity');
  if (env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI || env.AWS_CONTAINER_CREDENTIALS_FULL_URI) sites.add('aws:container');
  const statics = (env.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY) || profiles.some((profile) => profile.aws_access_key_id && profile.aws_secret_access_key);
  if (!statics && !hostManaged && !(env.AWS_EC2_METADATA_DISABLED && env.AWS_EC2_METADATA_DISABLED !== 'false')) sites.add('aws:instance_metadata');
  for (const site of sites) reader.onUntraced(site);
  return learned;
}
