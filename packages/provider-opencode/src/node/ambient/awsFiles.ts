// ------------------------------------------------------------------------------------------------
//                awsFiles.ts - The AWS shared config and credentials files, read as OpenCode 2.2.5's bundled loader reads them (item 6) - Dependencies: boundedFile
// ------------------------------------------------------------------------------------------------

import { join, resolve, sep } from 'node:path';

import { readOpenCodeFileBounded } from '../boundedFile.js';
import { OPENCODE_AMBIENT_FILE_BYTES, type OpenCodeAmbientLaunch } from './types.js';

/** One profile's (or SSO session's) keys, a sub-section's as `parent.key`. */
export type OpenCodeAwsProfile = Readonly<Record<string, string>>;

const SECTION_TYPES = ['profile', 'sso-session', 'services'];
// No `u` flag: in the original's class, `\w-@` is a literal `-` only outside Unicode mode.
const PREFIXED = /^([\w-]+)\s(["'])?([\w-@+.%:/]+)\2$/;
const FORBIDDEN = ['__proto__', 'profile __proto__'];

/**
 * `@smithy/shared-ini-file-loader`'s `parseIni`: each line cut at a `;` or `#` that starts it or follows whitespace,
 * then trimmed; `[name]` a section (`[profile name]`, `[sso-session name]`, `[services name]` as `type.name`, any other
 * `[word name]` ignored); `key = value` in a section, an empty value opening a sub-section its indented lines extend.
 * A `__proto__` profile throws, which leaves that file empty.
 */
export function openCodeAwsParse(text: string): Record<string, Record<string, string>> {
  const map: Record<string, Record<string, string>> = Object.create(null) as Record<string, Record<string, string>>;
  let section: string | undefined;
  let subsection: string | undefined;
  for (const line of text.split(/\r?\n/u)) {
    const trimmed = line.split(/(^|\s)[;#]/u)[0]!.trim();
    if (trimmed[0] === '[' && trimmed[trimmed.length - 1] === ']') {
      section = undefined;
      subsection = undefined;
      const name = trimmed.substring(1, trimmed.length - 1);
      const matches = PREFIXED.exec(name);
      if (matches) {
        if (SECTION_TYPES.includes(matches[1]!)) section = `${matches[1]}.${matches[3]}`;
      } else section = name;
      if (FORBIDDEN.includes(name)) throw new Error(`Found invalid profile name "${name}"`);
    } else if (section) {
      const at = trimmed.indexOf('=');
      if (at === 0 || at === -1) continue;
      const [key, value] = [trimmed.substring(0, at).trim(), trimmed.substring(at + 1).trim()];
      if (value === '') subsection = key;
      else {
        if (subsection && line.trimStart() === line) subsection = undefined;
        map[section] ??= Object.create(null) as Record<string, string>;
        map[section]![subsection ? `${subsection}.${key}` : key] = value;
      }
    }
  }
  return map;
}

/** The loader's home: `HOME`, `USERPROFILE`, then `HOMEDRIVE` with `HOMEPATH`; past them the account's, which the provider cannot read. */
export function openCodeAwsHome(env: Readonly<Record<string, string>>): string | undefined {
  if (env.HOME) return env.HOME;
  if (env.USERPROFILE) return env.USERPROFILE;
  if (env.HOMEPATH) return `${env.HOMEDRIVE ?? `C:${sep}`}${env.HOMEPATH}`;
  return undefined;
}

/** Every section the files hold, each file's own (never merged, so a key both set is learned twice), and what the provider could not read. */
export type OpenCodeAwsFiles = Readonly<{ sections: readonly OpenCodeAwsProfile[]; untraced: number; unread: number }>;

/**
 * `parseKnownFiles`'s files: the config file (`AWS_CONFIG_FILE`, else `~/.aws/config`) and the credentials file
 * (`AWS_SHARED_CREDENTIALS_FILE`, else `~/.aws/credentials`), a leading `~/` against the loader's home and any other
 * relative path against OpenCode's working directory.
 */
export async function openCodeAwsFiles(launch: OpenCodeAmbientLaunch): Promise<OpenCodeAwsFiles> {
  const { env } = launch;
  const home = openCodeAwsHome(env);
  let untraced = 0;
  let unread = 0;
  const located = (path: string | undefined, fallback: readonly string[]) => {
    const chosen = path || (home ? join(home, ...fallback) : undefined);
    if (chosen?.startsWith('~/')) return home ? join(home, chosen.slice(2)) : undefined;
    return chosen === undefined ? undefined : resolve(launch.cwd, chosen);
  };
  const read = async (path: string | undefined) => {
    if (path === undefined) {
      untraced += 1;
      return {};
    }
    const found = await readOpenCodeFileBounded(path, OPENCODE_AMBIENT_FILE_BYTES, launch.signal);
    if (found.kind === 'unread') unread += 1;
    try {
      return found.kind === 'text' ? openCodeAwsParse(found.text) : {};
    } catch {
      return {};
    }
  };
  const config = await read(located(env.AWS_CONFIG_FILE, ['.aws', 'config']));
  const credentials = await read(located(env.AWS_SHARED_CREDENTIALS_FILE, ['.aws', 'credentials']));
  return { sections: [...Object.values(config), ...Object.values(credentials)], untraced, unread };
}
