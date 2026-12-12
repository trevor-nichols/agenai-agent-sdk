// ------------------------------------------------------------------------------------------------
//                google.ts - Every credential Google's application default credentials hold for OpenCode 2.2.5's Vertex loader (item 6) - Dependencies: boundedFile, googleAccounts, googleValues
// ------------------------------------------------------------------------------------------------

import { X509Certificate } from 'node:crypto';
import { join, resolve } from 'node:path';

import { readOpenCodeFileBounded } from '../boundedFile.js';
import type { OpenCodeCredentialObservation } from '../credentialSources.js';
import { openCodeGoogleAccountRoute } from './googleAccounts.js';
import { openCodeGoogleRouteValues, type OpenCodeGoogleFound, type OpenCodeGoogleRead } from './googleValues.js';
import { openCodeJsonParsed, openCodeJsonRecord as record, openCodeWithJsonSpellings } from './json.js';
import { OPENCODE_AMBIENT_FILE_BYTES, type OpenCodeAmbientCredentials, type OpenCodeAmbientLaunch } from './types.js';

/**
 * Every place `GoogleAuth` finds a credential file for the Vertex loader: the file `GOOGLE_APPLICATION_CREDENTIALS` (or
 * its lowercase form) names, against OpenCode's working directory, and gcloud's `application_default_credentials.json`
 * in OpenCode's override, `CLOUDSDK_CONFIG` (`~` and `~/` its home), and in `$HOME/.config/gcloud`. `unknown` counts
 * a location that needs a home the environment lacks.
 */
function credentialFiles(launch: OpenCodeAmbientLaunch): Readonly<{ paths: readonly string[]; unknown: number }> {
  const { env, cwd } = launch;
  const paths: string[] = [];
  let unknown = 0;
  const named = env.GOOGLE_APPLICATION_CREDENTIALS || env.google_application_credentials;
  if (named) paths.push(resolve(cwd, named));
  const directory = env.CLOUDSDK_CONFIG;
  if (directory) {
    const located = directory === '~' ? env.HOME : directory.startsWith('~/') ? env.HOME && join(env.HOME, directory.slice(2)) : directory;
    if (located) paths.push(resolve(cwd, located, 'application_default_credentials.json'));
    else unknown += 1;
  }
  if (env.HOME) paths.push(join(env.HOME, '.config', 'gcloud', 'application_default_credentials.json'));
  return { paths: [...new Set(paths)], unknown };
}

/**
 * Where `CertificateSubjectTokenSupplier` finds a certificate configuration, every place it looks: a certificate
 * source's `certificate_config_location`, `GOOGLE_API_CERTIFICATE_CONFIG`, and the well-known file
 * (`getWellKnownCertificateConfigFileLocation`: `certificate_config.json` in `CLOUDSDK_CONFIG`, else gcloud's directory
 * under `APPDATA` on Windows or `$HOME/.config`), each against OpenCode's working directory.
 */
function certificateConfigs(launch: OpenCodeAmbientLaunch, locations: readonly unknown[]): readonly string[] {
  const { env, cwd } = launch;
  const directory = env.CLOUDSDK_CONFIG || (process.platform === 'win32' ? join(env.APPDATA || '', 'gcloud') : join(env.HOME || '', '.config', 'gcloud'));
  return [...new Set([...locations, env.GOOGLE_API_CERTIFICATE_CONFIG, join(directory, 'certificate_config.json')]
    .filter((path): path is string => typeof path === 'string' && path !== '').map((path) => resolve(cwd, path)))];
}

/** Google reads the certificate as bytes and parses it before it opens the private key. */
async function certificateKey(config: string, read: OpenCodeGoogleRead): Promise<string | undefined> {
  const workload = record(record(record(openCodeJsonParsed(await read(config)))?.cert_configs)?.workload);
  const cert = workload?.cert_path;
  const key = workload?.key_path;
  if (typeof cert !== 'string' || !cert || typeof key !== 'string' || !key) return undefined;
  const bytes = await read(cert, 'latin1');
  if (bytes === undefined) return undefined;
  try {
    new X509Certificate(Buffer.from(bytes, 'latin1'));
  } catch {
    return undefined;
  }
  return read(key);
}

/**
 * For a server the provider launched, every credential the application default credential files hold, whichever a
 * Vertex route would use: each file's credential, and each `source_credentials` nested in it, read the same way
 * (`googleValues.ts`), and the private key (`cert_configs.workload.key_path`) of every certificate configuration it
 * can find, whatever source names it. Once OpenCode can use a Vertex provider (`inUse`), the access token Google
 * derives when it runs, from a file or the metadata server, is untraced.
 */
export async function openCodeGoogleCredentials(launch: OpenCodeAmbientLaunch, inUse: boolean): Promise<OpenCodeAmbientCredentials> {
  let unread = 0;
  const read: OpenCodeGoogleRead = async (path, encoding) => {
    const found = await readOpenCodeFileBounded(resolve(launch.cwd, path), OPENCODE_AMBIENT_FILE_BYTES, launch.signal, encoding ? { encoding } : undefined);
    if (found.kind === 'unread') unread += 1;
    return found.kind === 'text' ? found.text : undefined;
  };
  const { paths, unknown } = credentialFiles(launch);
  const observations: OpenCodeCredentialObservation[] = [];
  const locations: unknown[] = [];
  let deeper = 0;
  const executableAllowed = launch.env.GOOGLE_EXTERNAL_ACCOUNT_ALLOW_EXECUTABLES === '1';
  for (const path of paths) {
    const document = await read(path);
    if (document === undefined) continue;
    const account = openCodeGoogleAccountRoute(record(openCodeJsonParsed(document)));
    if (!account) continue;
    if (account === 'untraced') {
      deeper += 1;
      continue;
    }
    const found: OpenCodeGoogleFound = { observations: [], locations, document };
    await openCodeGoogleRouteValues(account.route, read, executableAllowed, found);
    observations.push(...openCodeWithJsonSpellings(found.observations, [document]));
  }
  for (const config of certificateConfigs(launch, locations)) {
    const value = await certificateKey(config, read);
    if (value !== undefined) observations.push({ source: 'googlePrivateKeyFile', value });
  }
  return { observations, untraced: unknown + deeper + Number(inUse), unread };
}
