import { join, resolve } from 'node:path';

import type { OpenCodeProcessContext } from '../configurationContext.js';
import { openCodeEffectiveConfiguration, openCodeProviderEntries } from '../configurationFieldMapping.js';
import { openCodeJsonRecord as record } from './json.js';
import { OPENCODE_AMBIENT_CACHE_FILES } from './types.js';

const CLAUDE_AGENT = 'claude-agent';
const OAUTH_SUFFIXES = ['', '-staging-oauth', '-local-oauth', '-custom-oauth'];

export type OpenCodeClaudeStore = 'claude-credentials' | 'claude-device-keys' | 'claude-configuration' | 'claude-settings';

function configDirs(entry: unknown): readonly string[] {
  const settings = record(entry);
  return [record(settings?.settings)?.configDir, record(settings?.options)?.configDir]
    .flatMap((value) => Array.isArray(value) ? value as unknown[] : [value])
    .filter((value): value is string => typeof value === 'string');
}

function providerDirs(provider: unknown) {
  const models = Object.values(record(record(provider)?.models) ?? {});
  return [provider, ...models.flatMap((model) => {
    const variants = record(model)?.variants;
    return [model, ...Array.isArray(variants) ? variants as unknown[] : Object.values(record(variants) ?? {})];
  })].flatMap(configDirs);
}

/** OpenCode uses configDir from the Claude connection and from the options it merges for a model's request. */
export function openCodeClaudeConfigurationDirectories({ documents, report, process }: OpenCodeProcessContext) {
  const { cwd, env: { HOME: home } } = process;
  const data = record(report?.providers)?.data;
  const paths = [
    ...documents.flatMap((document) => openCodeProviderEntries(openCodeEffectiveConfiguration(document))
      .flatMap(({ id, value }) => id === CLAUDE_AGENT ? providerDirs(value) : [])),
    ...(Array.isArray(data) ? data.flatMap((provider) => record(provider)?.id === CLAUDE_AGENT ? providerDirs(provider) : []) : []),
  ];
  const folders = new Set<string>();
  let untraced = 0;
  for (const path of paths) {
    if (path.startsWith('~/') && !home) {
      untraced += 1;
      continue;
    }
    folders.add(resolve(cwd, path.startsWith('~/') ? join(home!, path.slice(2)) : path));
  }
  const directories = [...folders];
  return { directories: directories.slice(0, OPENCODE_AMBIENT_CACHE_FILES),
    untraced: untraced + Math.max(0, directories.length - OPENCODE_AMBIENT_CACHE_FILES) };
}

/** Include each Claude configuration directory and the credential file selected by a secure-storage override. */
export function openCodeClaudeStoreFiles({ process }: OpenCodeProcessContext, directories: readonly string[]) {
  const { cwd, env } = process;
  const home = env.HOME || undefined;
  const standard = home && join(home, '.claude');
  const parent = env.CLAUDE_CONFIG_DIR;
  const secure = env.CLAUDE_SECURESTORAGE_CONFIG_DIR;
  // OpenCode drops an explicit default-folder overlay when the parent leaves CLAUDE_CONFIG_DIR unset.
  const defaultFolder = standard && resolve(cwd, standard);
  const configured = parent === undefined ? directories.filter((directory) => directory !== defaultFolder) : directories;
  const files = new Map<string, OpenCodeClaudeStore>();
  const add = (directory: string | undefined, name: string, store: OpenCodeClaudeStore) => {
    if (directory !== undefined) files.set(resolve(cwd, directory, name), store);
  };
  if (secure !== undefined) add((secure || standard)?.normalize('NFC'), '.credentials.json', 'claude-credentials');
  // The original parent path can name a different file from its NFC spelling.
  add(parent || standard, '.credentials.json', 'claude-credentials');
  for (const directory of [parent, ...configured]) {
    const folder = directory || standard;
    const settingsHome = directory || home;
    add(folder?.normalize('NFC'), '.credentials.json', 'claude-credentials');
    add(folder, '.device-keys.json', 'claude-device-keys');
    add(folder, '.config.json', 'claude-configuration');
    for (const suffix of OAUTH_SUFFIXES) add(settingsHome, `.claude${suffix}.json`, 'claude-configuration');
    for (const name of ['settings.json', 'cowork_settings.json']) add(folder, name, 'claude-settings');
  }
  add(standard, '.device-keys.json', 'claude-device-keys');
  return [...files];
}
