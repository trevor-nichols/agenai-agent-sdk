// ------------------------------------------------------------------------------------------------
//                awsProfiles.ts - Every credential the AWS chain's stores hold, as aws-config reads them - Dependencies: pluginServers
// ------------------------------------------------------------------------------------------------

import { readdir } from 'node:fs/promises';
import { join } from 'node:path';

import { codexHttpHeaderValue } from './credentialHttp.js';
import { codexAsciiLower } from './credentialNames.js';
import { codexNativeText } from './credentialSpellings.js';
import { codexStoredValue, type CodexStoredValue } from './credentialValues.js';
import { codexAbortable, readCodexJsonFile, readCodexTextFile } from './pluginServers.js';
import { codexJsonValues, type CodexStoreLiterals } from './storeFields.js';
import { codexClassifiedSecrets, codexStoreString, type CodexStoreString } from './storeSchemas.js';
import { codexStorePath } from './storePaths.js';

/** Properties whose presence makes aws-config obtain credentials at run time, from a command, a token or a role. */
const DYNAMIC_PROPERTIES = ['role_arn', 'credential_process', 'credential_source', 'sso_session', 'sso_start_url', 'web_identity_token_file', 'login_session'];
/** Variables that send aws-config to a web identity or container route, whose credentials it obtains at run time. */
const DYNAMIC_VARIABLES = ['AWS_WEB_IDENTITY_TOKEN_FILE', 'AWS_ROLE_ARN', 'AWS_CONTAINER_CREDENTIALS_RELATIVE_URI', 'AWS_CONTAINER_CREDENTIALS_FULL_URI'];

const trimProfile = (value: string) => value.replace(/^[ \t]+|[ \t]+$/gu, '');

/** aws-runtime trims ASCII space/tab in assignments, retains quotes, and folds ASCII property names. */
function parseSections(text: string): Map<string, string>[] {
  const sections: Map<string, string>[] = [];
  let current: Map<string, string> | undefined;
  let previous: string | undefined;
  for (const raw of text.split(/\r?\n/u)) {
    const trimmed = trimProfile(raw);
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';')) continue;
    const header = /^\[([^\]]*)\][ \t]*(?:[#;].*)?$/su.exec(trimmed);
    if (header) {
      current = new Map();
      sections.push(current);
      previous = undefined;
      continue;
    }
    if (current === undefined) continue;
    const comment = /\p{White_Space}[#;]/u.exec(raw);
    const line = comment ? raw.slice(0, comment.index + 1) : raw;
    if (/^[ \t]/u.test(line)) {
      if (previous !== undefined) current.set(previous, current.get(previous) + '\n' + trimProfile(line));
      continue;
    }
    const equals = line.indexOf('=');
    if (equals < 0) continue;
    previous = codexAsciiLower(trimProfile(line.slice(0, equals)));
    current.set(previous, trimProfile(line.slice(equals + 1)));
  }
  return sections;
}

/** Token caches aws-config keeps, at most this many files each. */
const MAX_CACHE_FILES = 64;

function record(value: unknown): Readonly<Record<string, unknown>> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/**
 * aws-config's token caches, by their classified fields (`storeSchemas.ts`): every SSO token and client registration in
 * `~/.aws/sso/cache` (`accessToken`, `refreshToken`, `clientSecret`) and every login in `AWS_LOGIN_CACHE_DIRECTORY` or
 * `~/.aws/login/cache` (`accessToken`'s `secretAccessKey` and `sessionToken`, `refreshToken`, `idToken`, `dpopKey`); a
 * field neither lists fails closed. A cache the provider cannot list, a file it cannot read or parse, or more files
 * than it reads leaves the caches unread.
 */
async function cachedTokens(env: Readonly<Record<string, string | undefined>>, cwd: string | undefined, signal: AbortSignal): Promise<{ values: readonly CodexStoredValue[]; unread: boolean }> {
  const values: CodexStoredValue[] = [];
  let unread = false;
  const caches: readonly (readonly ['awsSsoCache' | 'awsLoginCache', string, (file: Readonly<Record<string, unknown>>) => CodexStoreString[]])[] = [
    ['awsSsoCache', codexStorePath('~/.aws/sso/cache', env, cwd), (file) => codexClassifiedSecrets(file, 'aws sso cache')],
    // An earlier login cache held the access token as a string, which is a credential whole.
    ['awsLoginCache', codexStorePath(env.AWS_LOGIN_CACHE_DIRECTORY?.trim() || '~/.aws/login/cache', env, cwd), (file) => [
      ...codexStoreString(file, 'accessToken'), ...codexClassifiedSecrets(file, 'aws login cache'),
    ]],
  ];
  for (const [key, directory, fields] of caches) {
    const names = await codexAbortable(readdir(directory), signal).catch((error: unknown) => {
      if (signal.aborted) throw error;
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') unread = true;
      return [] as string[];
    });
    const files = names.filter((entry) => entry.endsWith('.json')).sort();
    if (files.length > MAX_CACHE_FILES) unread = true;
    for (const name of files.slice(0, MAX_CACHE_FILES)) {
      const literals: CodexStoreLiterals = new WeakMap();
      const file = await readCodexJsonFile(join(directory, name), signal, literals).catch((error: unknown) => {
        if (signal.aborted) throw error;
        unread = true;
        return undefined;
      });
      values.push(...codexJsonValues(key, fields(record(file)), literals));
    }
  }
  return { values, unread };
}

const present = (value: string | undefined): value is string => value !== undefined && value.trim() !== '';

export interface CodexAwsCredentials {
  /** Every secret key, session token and token file's text the chain's files and environment hold. */
  readonly values: readonly CodexStoredValue[];
  /** Whether the chain may obtain credentials at run time, where the provider cannot read them. */
  readonly dynamic: boolean;
  /** Whether a profile file, token file or token cache was there and left unread; every other one is still read. */
  readonly unread: boolean;
}

/**
 * Every credential aws-config's stores hold, whichever profile a route would select: each section's
 * `aws_secret_access_key` and `aws_session_token`, in `~/.aws/credentials` and `~/.aws/config` (which
 * `AWS_SHARED_CREDENTIALS_FILE` and `AWS_CONFIG_FILE` move), and the text of each token file a section or the
 * environment names, and each token aws-config caches for SSO and login sessions. The chain may obtain credentials at
 * run time when any source is a role, process, SSO, web
 * identity, login session or container route, or when no static keys exist for it to find. As aws-runtime does, a file
 * it cannot read counts as empty and the rest are read; that file leaves the chain unread.
 */
export async function readCodexAwsCredentials(env: Readonly<Record<string, string | undefined>>, cwd: string | undefined, signal: AbortSignal): Promise<CodexAwsCredentials> {
  let unread = false;
  const text = async (path: string) => readCodexTextFile(codexStorePath(path, env, cwd), signal).catch((error: unknown) => {
    if (signal.aborted) throw error;
    unread = true;
    return undefined;
  });
  const sections = [
    ...parseSections(await text(env.AWS_CONFIG_FILE?.trim() || '~/.aws/config') ?? ''),
    ...parseSections(await text(env.AWS_SHARED_CREDENTIALS_FILE?.trim() || '~/.aws/credentials') ?? ''),
  ];
  const values: CodexStoredValue[] = [];
  const tokenFile = async (path: string | undefined, header = false) => {
    if (!present(path)) return;
    const token = await text(path);
    if (token !== undefined && (!header || codexHttpHeaderValue(token))) values.push(codexStoredValue(codexNativeText('awsTokenFile', token)));
  };
  for (const section of sections) {
    for (const field of ['aws_secret_access_key', 'aws_session_token']) {
      const value = section.get(field);
      if (value !== undefined) values.push(codexStoredValue(codexNativeText('awsProfile', value)));
    }
    await tokenFile(section.get('web_identity_token_file'));
  }
  await tokenFile(env.AWS_WEB_IDENTITY_TOKEN_FILE);
  await tokenFile(env.AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE, true);
  const caches = await cachedTokens(env, cwd, signal);
  values.push(...caches.values);
  const staticKeys = (present(env.AWS_ACCESS_KEY_ID) && (present(env.AWS_SECRET_ACCESS_KEY) || present(env.SECRET_ACCESS_KEY)))
    || sections.some((section) => present(section.get('aws_access_key_id')) && present(section.get('aws_secret_access_key')));
  const dynamic = sections.some((section) => DYNAMIC_PROPERTIES.some((property) => section.has(property)))
    || DYNAMIC_VARIABLES.some((name) => present(env[name])) || !staticKeys;
  return { values, dynamic, unread: unread || caches.unread };
}
