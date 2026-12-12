// ------------------------------------------------------------------------------------------------
//                serviceConfiguration.ts - The configuration OpenCode's background service reads from the environment its record gives it (item 6) - Dependencies: configurationDocuments, configurationEvaluation, boundedFile
// ------------------------------------------------------------------------------------------------

import { userInfo } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';

import { listOpenCodeSubdirectoriesBounded, readOpenCodeFileBounded } from '../boundedFile.js';
import type { OpenCodeProcessContext, OpenCodeServiceContext, OpenCodeServiceDocument } from '../configurationContext.js';
import { openCodeEvaluatedReferences } from '../configurationEvaluation.js';
import { OPENCODE_CONFIGURATION_SOURCE_MAX_BYTES } from '../configurationLearning.js';
import { openCodeJsonSpellings } from './json.js';
import type { OpenCodeServiceRecord } from './types.js';

/** The files OpenCode reads in its global configuration directory, and in `OPENCODE_CONFIG_DIR`. */
const DIRECTORY_FILES = Object.freeze(['config.json', 'opencode.json', 'opencode.jsonc']);
/** The files a project directory, its `.opencode`, a project overlay and the system directory hold. */
const PROJECT_FILES = Object.freeze(['opencode.json', 'opencode.jsonc']);

export function openCodeServiceGlobalRoot(env: Readonly<Record<string, string>>, cwd: string) {
  if (env.OPENCODE_CONFIG_DIR && isAbsolute(env.OPENCODE_CONFIG_DIR)) return env.OPENCODE_CONFIG_DIR;
  const configHome = env.XDG_CONFIG_HOME || (env.HOME && join(env.HOME, '.config'));
  return configHome ? resolve(cwd, configHome, 'opencode') : undefined;
}

/**
 * What OpenCode's background service reads as configuration for the instance it serves for its own home. OpenCode 2.4.2
 * starts it with the environment of the OpenCode that starts it, its record's (`service.json`) `env` over it, but for
 * `XDG_STATE_HOME`, and in its home. Every configuration it loads resolves against that environment: its global
 * configuration files, the inline configuration (`OPENCODE_CONFIG_CONTENT`, an empty one ignored), the file
 * `OPENCODE_CONFIG` names and the files in `OPENCODE_CONFIG_DIR`, a relative path, the inline configuration's
 * `{file:./…}` included, from its home; and what discovery finds for that home: every ancestor's `opencode.json`,
 * `opencode.jsonc` and `.opencode/`, each project's overlay, the system directory, and the managed preferences, which
 * count as unread. The service performs the same local project discovery for the requested location. The launch's
 * report identifies neither the service's explicitly named files nor their values.
 */
export async function openCodeServiceConfiguration({ env: serviceEnv, text: sourceText }: OpenCodeServiceRecord,
  context: Extract<OpenCodeProcessContext, { kind: 'launch' }>): Promise<Readonly<{ context: OpenCodeServiceContext; unread: number }>> {
  const { process: launch, directory: location } = context;
  const service = Object.fromEntries(Object.entries(serviceEnv).filter(([name]) => name !== 'XDG_STATE_HOME'));
  const spellings = openCodeJsonSpellings(sourceText === undefined ? [] : [sourceText], Object.values(service));
  const configured = new Map(Object.entries(service).map(([name, value]) => [name, { value, spellings: spellings.get(value) }]));
  const env: Readonly<Record<string, string>> = { ...launch.env, ...service };
  // CLI contenders merge the saved environment before exec. Desktop can apply the overlay after entering its startup home.
  const startupHome = launch.env.HOME || launch.cwd;
  const cwd = env.HOME || startupHome;
  const homes = new Set([cwd, startupHome]);
  const read = (path: string) => readOpenCodeFileBounded(path, OPENCODE_CONFIGURATION_SOURCE_MAX_BYTES, launch.signal);
  const documents: OpenCodeServiceDocument[] = [];
  const paths = new Set<string>();
  let unread = 0;
  const load = async (source: string, path?: string, inlineBase = cwd) => {
    const base = path ? dirname(path) : inlineBase;
    const { unread: missing, ...evaluated } = await openCodeEvaluatedReferences(source, { env, base, read });
    unread += missing + (evaluated.resolved ? 0 : 1);
    if (path !== undefined || evaluated.resolved) documents.push({
      written: evaluated.written, sourceText: source, evaluated, ...(path === undefined ? {} : { path }),
    });
  };
  const file = async (path: string | undefined, required: boolean) => {
    if (path === undefined) {
      unread += 1;
      return;
    }
    if (paths.has(path)) return;
    paths.add(path);
    const found = await read(path);
    if (found.kind === 'text') await load(found.text, path);
    else if (found.kind === 'unread' || required) unread += 1;
  };
  const directory = async (path: string | undefined, names: readonly string[] = DIRECTORY_FILES) => {
    if (path === undefined) unread += 1;
    else for (const name of names) await file(join(path, name), false);
  };
  const global = openCodeServiceGlobalRoot(env, cwd);
  await directory(global);
  if (env.OPENCODE_CONFIG_CONTENT) {
    for (const base of new Set([...homes, location].filter(Boolean))) await load(env.OPENCODE_CONFIG_CONTENT, undefined, base);
  }
  for (const home of homes) {
    if (env.OPENCODE_CONFIG) await file(resolve(home, env.OPENCODE_CONFIG), home === cwd);
    if (env.OPENCODE_CONFIG_DIR) await directory(resolve(home, env.OPENCODE_CONFIG_DIR));
  }
  // The instance it serves for its own home, as 2.4.2's `ConfigDiscovery` finds its sources: every ancestor's files and
  // `.opencode`, the home's included, each project's overlay, the system directory and the managed preferences.
  for (const root of new Set([...homes, location].filter(Boolean))) {
    for (let at = resolve(root); ; at = dirname(at)) {
      await directory(at, PROJECT_FILES);
      await directory(join(at, '.opencode'), PROJECT_FILES);
      if (dirname(at) === at) break;
    }
  }
  if (global) {
    const overlays = await listOpenCodeSubdirectoriesBounded(join(global, 'project'), launch.signal);
    if (overlays === undefined) unread += 1;
    for (const overlay of overlays?.names ?? []) await directory(join(global, 'project', overlay), PROJECT_FILES);
    unread += overlays?.unanswered ?? 0;
  }
  await directory(systemDirectory(env), PROJECT_FILES);
  // A managed preference is a property list, which the provider does not read: what it designates is untraced.
  for (const path of managedPreferences()) if ((await read(path)).kind !== 'missing') unread += 1;
  return { context: { kind: 'service', directory: location, process: { ...launch, cwd, env }, documents, configured, environmentText: sourceText }, unread };
}

/** 2.4.2's system configuration directory. */
function systemDirectory(env: Readonly<Record<string, string>>): string {
  if (process.platform === 'darwin') return '/Library/Application Support/opencode';
  if (process.platform === 'win32') return join(env.ProgramData || 'C:\\ProgramData', 'opencode');
  return '/etc/opencode';
}

/** 2.4.2's managed preferences, the user's and the machine's (macOS only). */
function managedPreferences(): readonly string[] {
  if (process.platform !== 'darwin') return [];
  let user = 'user';
  try { user = userInfo().username; } catch { /* OpenCode's own fallback */ }
  return [join('/Library/Managed Preferences', user, 'ai.opencode.managed.plist'), '/Library/Managed Preferences/ai.opencode.managed.plist'];
}
