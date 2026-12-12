// ------------------------------------------------------------------------------------------------
//                npmChain.ts - The npm configuration OpenCode installs packages with, loaded as its bundled @npmcli/config loads it (item 6) - Dependencies: boundedFile, ini
// ------------------------------------------------------------------------------------------------

import { join, resolve } from 'node:path';

import { listOpenCodeSubdirectoriesBounded, readOpenCodeFileBounded } from '../boundedFile.js';
import { openCodeSliceSpelling } from '../credentialForms.js';
import type { OpenCodeCredentialSpelling } from '../credentialNames.js';
import { OPENCODE_NPM_REFERENCE, openCodeNpmReferenceSyntax, openCodeProjectOrigin, type OpenCodeValueOrigin,
  type OpenCodeValueSpan } from '../credentialValue.js';
import type { OpenCodeWrittenCredential } from '../credentialSources.js';
import { openCodeIniDecode, openCodeIniSpelling } from './ini.js';
import type { OpenCodeAmbientLaunch } from './types.js';

const NPMRC_MAX_BYTES = 1_048_576;
/** The package folders under OpenCode's npm cache read at most: one per package OpenCode installed. */
const PACKAGE_FOLDERS_MAX = 256;
/** The settings npm defines as a path: `~/` resolves against its home, anything else against OpenCode's working directory. */
const PATH_KEYS = new Set(['userconfig', 'globalconfig', 'prefix']);
/** Credential settings npm defines as strings, whose `true` or `null` stays text; any other key's becomes the literal. */
const STRING_KEYS = new Set(['_auth', 'key', 'otp']);
const LITERALS: Readonly<Record<string, unknown>> = { true: true, false: false, null: null, undefined };
/** A package folder OpenCode has not made yet, holding no file: the configuration it would install a new package with. */
const UNMADE = join('/', '\0opencode-package-folder');

type NpmSource = 'configuration' | 'environment';
type ExpansionChange = Readonly<{ start: number; end: number; sourceEnd: number }> & (
  | Readonly<{ kind: 'substitution'; valueStart: number }>
  | Readonly<{ kind: 'literal' | 'empty' }>);
type NpmSpelling = OpenCodeWrittenCredential<'json' | 'ini'>;
export type OpenCodeNpmField = Readonly<{
  value: unknown;
  source: NpmSource;
  changes?: readonly ExpansionChange[];
  written?: NpmSpelling;
  spellings?: readonly NpmSpelling[];
  /** The JSON a quoted value wrote, where `ini` parsed it to a non-string. */
  literal?: string;
}>;

/** `@npmcli/config`'s env-replace: `${NAME}` from the environment, `${NAME?}` empty when unset, `\${` literal. */
function expand(value: string, env: Readonly<Record<string, string | undefined>>) {
  const changes: ExpansionChange[] = [];
  let offset = 0;
  const expanded = value.replace(OPENCODE_NPM_REFERENCE, (whole, slashes: string, name: string, optional: string | undefined, start: number) => {
    const escaped = slashes.length % 2 !== 0;
    const found = escaped ? undefined : env[name];
    const replacement = escaped ? whole.slice((slashes.length + 1) / 2)
      : slashes.slice(slashes.length / 2) + (found ?? (optional === '?' ? '' : `\${${name}}`));
    if (replacement !== whole || found !== undefined) {
      const end = start + offset + replacement.length;
      const location = { start: start + offset, end, sourceEnd: start + whole.length };
      changes.push(found === undefined ? { ...location, kind: escaped ? 'literal' : 'empty' }
        : { ...location, kind: 'substitution', valueStart: end - found.length });
      offset += replacement.length - whole.length;
    }
    return replacement;
  });
  return { value: expanded, changes };
}

export const openCodeNpmExpanded = (value: string, env: Readonly<Record<string, string | undefined>>): string => expand(value, env).value;

/** Project npm references to the effective value using the common classifier's reference syntax. */
export function openCodeNpmSyntax(value: string, origin: OpenCodeValueOrigin, span: OpenCodeValueSpan,
  written?: OpenCodeCredentialSpelling): string {
  return openCodeNpmReferenceSyntax(value, written?.text ?? value, written?.offsets, openCodeProjectOrigin(origin, ...span));
}

/** Bytes supplied by npm substitutions or kept literal by npm's escape. */
export function openCodeNpmOrigin(field: OpenCodeNpmField): OpenCodeValueOrigin {
  return (field.changes ?? []).flatMap((change): OpenCodeValueSpan[] => {
    if (change.kind === 'empty') return [];
    const from = change.kind === 'substitution' ? change.valueStart : change.start;
    return from < change.end ? [[from, change.end]] : [];
  });
}

/** Map an unchanged range in an expanded field back to the configured string. */
export function openCodeNpmConfiguredSpan(field: OpenCodeNpmField, start: number, end: number): readonly [number, number] | undefined {
  let offset = 0;
  for (const change of field.changes ?? []) {
    if (change.start >= end) break;
    if (change.end > start) return undefined;
    offset = change.sourceEnd - change.end;
  }
  return [start + offset, end + offset];
}

/** Two sources loaded as one: `@npmcli/config` throws, and OpenCode installs with an empty configuration (`{}`). */
class DoubleLoad extends Error {}

/** What a load could not trace: a home npm needs but the environment lacks, and files not read in time. */
export type OpenCodeNpmGaps = { untraced: number; unread: number };

/**
 * One `new Config({ cwd, env: process.env, argv: ['--prefix', folder] }).load()` as OpenCode 2.2.5 runs it (`Q(f)`):
 * every layer it loads, whichever key npm then takes from which, up to a source loaded twice, where it throws.
 * The layers are default, builtin, global, user, project, env, cli, each reading through the ones above it. `load()`
 * reads the `npm_config_*` variables (keys dashed and lowercased unless scoped to a registry), then the project `.npmrc`
 * (skipped when it is the user file, or in global mode), then the file `userconfig` names, then the one `globalconfig`
 * names, each setting looked up through the layers loaded so far: `globalconfig` set in the user or project file is
 * followed, as is `userconfig` set in the project file, never either in the file it would replace. The builtin file sits
 * inside the binary's own file system, which holds none. Each key is expanded and each value parsed as `parseField` does.
 */
export async function openCodeNpmConfiguration(launch: OpenCodeAmbientLaunch, folder: string | undefined,
  gaps: OpenCodeNpmGaps): Promise<readonly Readonly<Record<string, OpenCodeNpmField>>[]> {
  const { env, cwd } = launch;
  const home = env.HOME;
  const layers = new Map<string, Readonly<Record<string, OpenCodeNpmField>>>();
  const sources = new Set<string>();
  const parseField = (value: unknown, key: string, source: NpmSource): OpenCodeNpmField => {
    if (typeof value !== 'string') return { value, source };
    const trimmed = value.trim();
    if (!PATH_KEYS.has(key) && !STRING_KEYS.has(key) && Object.hasOwn(LITERALS, trimmed)) return { value: LITERALS[trimmed], source };
    const field = { ...expand(trimmed, env), source };
    if (!PATH_KEYS.has(key)) return field;
    if (!field.value.startsWith('~/')) return { ...field, value: resolve(cwd, field.value) };
    if (home) return { ...field, value: resolve(home, field.value.slice(2)) };
    gaps.untraced += 1;
    return { ...field, value: undefined };
  };
  const load = (where: string, data: Readonly<Record<string, unknown>>, from: string,
    written?: ReadonlyMap<string, Readonly<{ value: string; spelling: OpenCodeWrittenCredential<'json' | 'ini'> }>>,
    literals?: ReadonlyMap<string, Readonly<{ value: unknown; text: string }>>) => {
    if (sources.has(from)) throw new DoubleLoad();
    sources.add(from);
    const parsed: Record<string, OpenCodeNpmField> = {};
    for (const [key, value] of Object.entries(data)) {
      const expanded = openCodeNpmExpanded(key, env);
      const parsedField = parseField(value, expanded, where === 'env' ? 'environment' : 'configuration');
      const literal = literals?.get(key);
      const field = literal && literal.value === value ? { ...parsedField, literal: literal.text } : parsedField;
      const source = written?.get(key);
      if (source && source.value === value) {
        const start = source.value.length - source.value.trimStart().length;
        const trimmed = source.value.trim();
        const cut = openCodeSliceSpelling(source.spelling, start, start + trimmed.length);
        const spelling = { ...cut, encoding: source.spelling.encoding };
        parsed[expanded] = { ...field, written: spelling, spellings: field.value === trimmed ? [spelling] : undefined };
      } else parsed[expanded] = field;
    }
    layers.set(where, parsed);
  };
  const get = (key: string): unknown => {
    for (const where of ['cli', 'env', 'project', 'user', 'global']) {
      const layer = layers.get(where);
      if (layer && Object.hasOwn(layer, key)) return layer[key]?.value;
    }
    if (key === 'globalconfig') return resolve(String(get('prefix')), 'etc/npmrc');
    if (key === 'userconfig') return parseField('~/.npmrc', 'userconfig', 'configuration').value;
    return undefined;
  };
  const file = async (where: string, path: unknown) => {
    if (typeof path !== 'string') return;
    if (sources.has(path)) throw new DoubleLoad();
    const read = path.startsWith(UNMADE) ? { kind: 'missing' as const } : await readOpenCodeFileBounded(path, NPMRC_MAX_BYTES, launch.signal);
    if (read.kind === 'unread') gaps.unread += 1;
    const written = new Map<string, Readonly<{ value: string; spelling: OpenCodeWrittenCredential<'json' | 'ini'> }>>();
    const literals = new Map<string, Readonly<{ value: unknown; text: string }>>();
    const data = read.kind === 'text' ? openCodeIniDecode(read.text, (key, value, raw) => {
      if (typeof value !== 'string') {
        const text = raw.trim();
        literals.set(key, { value, text: text.startsWith("'") ? text.slice(1, -1) : text });
        return;
      }
      const spelling = openCodeIniSpelling(raw, value);
      if (spelling) written.set(key, { value, spelling });
    }) : {};
    load(where, data, path, written, literals);
  };
  try {
    const prefix = folder ?? UNMADE;
    load('cli', { prefix }, 'command line options');
    load('env', Object.fromEntries(Object.entries(env).flatMap(([name, value]) => {
      if (!/^npm_config_/i.test(name) || value === '') return [];
      const key = name.slice('npm_config_'.length);
      return [[key.startsWith('//') ? key : key.replace(/(?!^)_/gu, '-').toLowerCase(), value]];
    })), 'environment');
    const project = resolve(prefix, '.npmrc');
    if (get('global') !== true && get('location') !== 'global' && project !== get('userconfig')) await file('project', project);
    await file('user', get('userconfig'));
    await file('global', get('globalconfig'));
  } catch (error) {
    if (!(error instanceof DoubleLoad)) throw error;
  }
  return [...layers.values()];
}

/**
 * OpenCode's npm cache's package folders (`<cache>/npm/<package>`, a scoped one nested under its scope), a symbolic
 * link to a folder included, as npm runs in it by path, at most `PACKAGE_FOLDERS_MAX`; each listing ends with the read's
 * deadline, as every file read does.
 */
export async function openCodeNpmPackageFolders(cache: string, launch: OpenCodeAmbientLaunch, gaps: OpenCodeNpmGaps): Promise<readonly string[]> {
  const listed = async (path: string): Promise<string[]> => {
    const listed = await listOpenCodeSubdirectoriesBounded(path, launch.signal);
    gaps.unread += listed === undefined ? 1 : listed.unanswered;
    return (listed?.names ?? []).map((name) => join(path, name));
  };
  const folders: string[] = [];
  for (const entry of await listed(join(cache, 'npm'))) {
    folders.push(...(entry.split(/[\\/]/u).pop()!.startsWith('@') ? await listed(entry) : [entry]));
    if (folders.length > PACKAGE_FOLDERS_MAX) {
      gaps.untraced += 1;
      return folders.slice(0, PACKAGE_FOLDERS_MAX);
    }
  }
  return folders;
}
