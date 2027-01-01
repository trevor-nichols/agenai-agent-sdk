// ------------------------------------------------------------------------------------------------
//                configurationReads.ts - Reading the files Claude Code reads, bounded, never written
// ------------------------------------------------------------------------------------------------
// Where Claude Code's configuration lives (its root and global config), and how every reader reads a
// file or lists a directory: without blocking, bounded in size, a missing file absent, and one that
// cannot be read or parsed absent too, leaving the read unfinished (`onUnreadable`), so its caller warns.
// Each read is one file operation (fileAccess.ts), kept by a file pass for every later run.

import { constants } from 'node:fs';
import type { Dirent } from 'node:fs';
import { lstat, open, readdir, realpath, stat } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { parseCredentialJson } from './credentialSpellings.js';
import { claudeCodeFileOperation } from './fileAccess.js';
import { isNativeRecord, type NativeRecord } from './nativeRecords.js';
import type { ClaudeCodeParsedJson } from './parsedJson.js';

/** Claude Code keeps per-project state in `.claude.json`, which grows; past this a file counts as unreadable. */
const FILE_BYTES_LIMIT = 64 << 20;
export const CLAUDE_CODE_ABSENT = new Set(['ENOENT', 'ENOTDIR']);
const ABSENT = CLAUDE_CODE_ABSENT;

export interface ClaudeCodeConfigurationPlace {
  readonly env: Readonly<Record<string, string>>;
  readonly configDir?: string;
  /** The session's working directory: its project and local scopes, and where Claude opens a relative path from. */
  readonly cwd?: string;
  /** The working directory's real path, Claude's `process.cwd()`: where a relative CLAUDE_CONFIG_DIR is opened from (claudeCodeStartingPlace). */
  readonly startingDirectory?: string;
  /** The account's home, which Claude's `os.homedir()` gives when its environment has no HOME (`os.userInfo()`'s when absent). */
  readonly accountHome?: string;
  /** Each plugin root by name: the ones Claude's init names, else every candidate a read before it finds (a name may have several). */
  readonly plugins?: Iterable<readonly [string, string]>;
  /** The MCP servers the application hands Claude Code (the SDK's `mcpServers`), which it reports in the dynamic scope. */
  readonly dynamic?: Readonly<Record<string, unknown>>;
  /** A file Claude Code may read could not be read or parsed. */
  readonly onUnreadable?: () => void;
  /** An encrypted private key and the passphrases that may open it, for the background unlocker (keyUnlocking.ts). */
  readonly locked?: (block: string, passphrases: readonly string[]) => void;
  /**
   * Claude's secure storage, by path, as the instance's latest read found it: a status reply's client IDs pair with its secrets the
   * moment that reply settles, without reading a file (reportLearning.ts).
   */
  readonly stores?: ClaudeCodeSecureStores;
  /** The documents the instance's reads have parsed, by their exact text (parsedJson.ts); without it each read parses its own. */
  readonly parsed?: ClaudeCodeParsedJson;
}

/** A file's JSON text parsed, through the instance's parsed documents when the place has them. */
export const claudeCodeParseJson = (text: string, place: Pick<ClaudeCodeConfigurationPlace, 'parsed'>): unknown =>
  (place.parsed ? place.parsed.parse(text) : parseCredentialJson(text));

/** Claude's secure storage by path, shared by an instance's reads: `revision` grows with each change any of them makes to it. */
export class ClaudeCodeSecureStores extends Map<string, unknown> {
  #revision = 0;

  /** Empty-source controlled queries learn from the process report only, including on replay. */
  constructor(readonly reportOnly = false) { super(); }

  get revision(): number {
    return this.#revision;
  }

  override set(path: string, document: unknown): this {
    if (!this.has(path) || !isDeepStrictEqual(this.get(path), document)) this.#revision += 1;
    return super.set(path, document);
  }

  override delete(path: string): boolean {
    if (this.has(path)) this.#revision += 1;
    return super.delete(path);
  }
}

/** Which file a read found (its device and inode), when the file system names one. */
type Identify = (identity: string) => void;

/** A JSON object file Claude Code may read; undefined when absent, and (reported) unreadable or not an object. */
export async function claudeCodeReadJson(path: string, place: ClaudeCodeConfigurationPlace, identify?: Identify): Promise<NativeRecord | undefined> {
  const text = await claudeCodeReadText(path, place, identify);
  try {
    const parsed = text === undefined ? undefined : claudeCodeParseJson(text, place);
    if (isNativeRecord(parsed)) return parsed;
  } catch {
    // Below: not JSON Claude Code could load either.
  }
  if (text !== undefined) place.onUnreadable?.();
  return undefined;
}

/** A JSON file of any shape (a monitors list); undefined when absent, and (reported) unreadable or not JSON. */
export async function claudeCodeReadJsonValue(path: string, place: ClaudeCodeConfigurationPlace): Promise<unknown> {
  const text = await claudeCodeReadText(path, place);
  if (text === undefined) return undefined;
  try {
    return claudeCodeParseJson(text, place);
  } catch {
    place.onUnreadable?.();
    return undefined;
  }
}

type BoundedRead = Readonly<{ kind: 'bytes'; bytes: Buffer; identity?: string } | { kind: 'absent' } | { kind: 'unreadable' }>;

/** The file's bytes and, from the handle that read them, which file it is (both stat fields exact, as bigints). */
async function boundedRead(path: string): Promise<BoundedRead> {
  try {
    const handle = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    try {
      const facts = await handle.stat({ bigint: true });
      if (!facts.isFile() || facts.size > FILE_BYTES_LIMIT) return { kind: 'unreadable' };
      return { kind: 'bytes', bytes: await handle.readFile(), ...(facts.ino ? { identity: `${facts.dev}:${facts.ino}` } : {}) };
    } finally {
      await handle.close();
    }
  } catch (error) {
    return ABSENT.has((error as NodeJS.ErrnoException).code ?? '') ? { kind: 'absent' } : { kind: 'unreadable' };
  }
}

/** A bounded file read. Keep original bytes for consumers, such as X.509, that accept binary data. */
export async function claudeCodeReadBytes(path: string, place: Pick<ClaudeCodeConfigurationPlace, 'onUnreadable'>, identify?: Identify): Promise<Buffer | undefined> {
  const read = await claudeCodeFileOperation<BoundedRead>(`read\0${path}`, () => boundedRead(path), { kind: 'absent' });
  if (read.kind === 'unreadable') place.onUnreadable?.();
  if (read.kind !== 'bytes') return undefined;
  if (read.identity) identify?.(read.identity);
  return read.bytes;
}

/** The UTF-8 text of a bounded file read. */
export async function claudeCodeReadText(path: string, place: ClaudeCodeConfigurationPlace, identify?: Identify): Promise<string | undefined> {
  return (await claudeCodeReadBytes(path, place, identify))?.toString('utf8');
}

/** A real file at the named path, as Google checks a certificate configuration before opening it. */
export async function claudeCodeIsRegularFile(path: string): Promise<boolean> {
  return claudeCodeFileOperation(`regular\0${path}`, () => lstat(path).then((entry) => entry.isFile(), () => false), false);
}

/** What a path names, following a link: a directory, a file, something else, or nothing. */
export function claudeCodePathKind(path: string): Promise<'directory' | 'file' | 'other' | undefined> {
  return claudeCodeFileOperation(`kind\0${path}`, () => stat(path).then((facts) => (facts.isDirectory() ? 'directory' as const
    : facts.isFile() ? 'file' as const : 'other' as const), () => undefined), undefined);
}

/** A path's real path, every link followed; undefined when it cannot be resolved. */
export function claudeCodeRealPath(path: string): Promise<string | undefined> {
  return claudeCodeFileOperation(`realpath\0${path}`, () => realpath(path).then((resolved) => resolved, () => undefined), undefined);
}

/** A directory entry as Claude Code follows it: a symbolic link is what it names (a loop ends at the walk's own depth bound). */
export async function claudeCodeEntryKind(directory: string, entry: Dirent): Promise<'directory' | 'file' | undefined> {
  if (entry.isDirectory()) return 'directory';
  if (entry.isFile()) return 'file';
  if (!entry.isSymbolicLink()) return undefined;
  const kind = await claudeCodePathKind(join(directory, entry.name));
  return kind === 'directory' || kind === 'file' ? kind : undefined;
}

/** A directory's entries, or the error code listing it gave (`ENOENT`, `ENOTDIR`, ...); none when a replay has not kept it. */
export function claudeCodeDirectoryEntries(path: string): Promise<readonly Dirent[] | string> {
  return claudeCodeFileOperation<readonly Dirent[] | string>(`entries\0${path}`,
    () => readdir(path, { withFileTypes: true }).then((entries) => entries, (error: NodeJS.ErrnoException) => error.code ?? 'EIO'), []);
}

/** Past this many entries a directory is unreadable, its entries none. */
const DIRECTORY_ENTRIES_LIMIT = 4096;

/** A directory's entry names; none when it is absent, and (reported) when it cannot be listed or is past the limit. */
export async function claudeCodeListDirectory(path: string, place: ClaudeCodeConfigurationPlace,
  include?: (entry: Dirent) => boolean): Promise<readonly string[]> {
  const entries = await claudeCodeDirectoryEntries(path);
  if (typeof entries !== 'string' && entries.length <= DIRECTORY_ENTRIES_LIMIT) {
    return (include ? entries.filter(include) : entries).map((entry) => entry.name);
  }
  if (typeof entries === 'string' && ABSENT.has(entries)) return [];
  place.onUnreadable?.();
  return [];
}

/** Claude's `os.homedir()`: HOME, else the account's home. */
export function claudeHome(place: ClaudeCodeConfigurationPlace): string | undefined {
  if (place.env.HOME) return place.env.HOME;
  if (place.accountHome !== undefined) return place.accountHome;
  try { return userInfo().homedir; } catch { return undefined; }
}

/**
 * Claude Code's configuration directory (CLAUDE_CONFIG_DIR, else `~/.claude`), where its legacy global config `.config.json` is,
 * and its global config's default path (`.claude.json`, or `.claude-custom-oauth.json` with a custom OAuth URL, under
 * CLAUDE_CONFIG_DIR, else the home), each a path in the directory Claude starts in when relative.
 */
export function claudeCodeConfigurationPlaces(place: ClaudeCodeConfigurationPlace) {
  const home = claudeHome(place);
  const configured = place.configDir ?? place.env.CLAUDE_CONFIG_DIR;
  const opened = (path: string) => resolve(place.startingDirectory ?? place.cwd ?? process.cwd(), path);
  const directory = configured ?? (home === undefined ? undefined : join(home, '.claude'));
  const root = directory === undefined ? undefined : opened(directory.normalize('NFC'));
  const defaultDirectory = configured || home;
  const name = `.claude${place.env.CLAUDE_CODE_CUSTOM_OAUTH_URL ? '-custom-oauth' : ''}.json`;
  return { root, legacy: root === undefined ? undefined : join(root, '.config.json'),
    modern: defaultDirectory ? opened(join(defaultDirectory, name)) : undefined };
}

/**
 * The place with the directory Claude's process starts in when its configuration directory is relative: the working directory's
 * real path, which the process's `process.cwd()` gives, never a link the session names.
 */
export async function claudeCodeStartingPlace<Place extends ClaudeCodeConfigurationPlace>(place: Place): Promise<Place> {
  const configured = place.configDir ?? place.env.CLAUDE_CONFIG_DIR;
  if (configured === undefined || isAbsolute(configured)) return place;
  const physical = await claudeCodeRealPath(place.cwd ?? process.cwd());
  return physical === undefined ? place : { ...place, startingDirectory: physical };
}

type FileFacts = Readonly<{ file: boolean; size: number; writable: boolean; links: number }> | Readonly<{ error: string }>;

/** What `stat` says of `path` (its target): a regular file or not, its size, whether a write bit is set, its links; else the error code. */
export function claudeCodeFileFacts(path: string): Promise<FileFacts> {
  return claudeCodeFileOperation<FileFacts>(`facts\0${path}`, () => stat(path).then((facts) => ({ file: facts.isFile(), size: facts.size,
    writable: (facts.mode & 0o222) !== 0, links: facts.nlink }), (error: NodeJS.ErrnoException) => ({ error: error.code ?? 'EIO' })), { error: 'EIO' });
}

/**
 * The global config Claude Code reads, as both releases select it (tests/support/releases/<version>/global-config.json): its legacy
 * `.config.json` when that is a regular file, nonempty or writable, and the default file is absent; or the legacy file is empty and
 * the default one cannot be looked at, or (on Linux) is empty, read-only and singly linked; or the legacy file is nonempty and the
 * default one is not a nonempty regular file, or both are and the legacy name is listed in its directory. Else the default path.
 */
export async function claudeCodeGlobalConfigPath(place: ClaudeCodeConfigurationPlace): Promise<string | undefined> {
  const { legacy, modern } = claudeCodeConfigurationPlaces(place);
  if (legacy === undefined) return modern;
  const old = await claudeCodeFileFacts(legacy);
  if ('error' in old || !old.file || (old.size === 0 && !old.writable)) return modern;
  const now = modern === undefined ? { error: 'ENOENT' } : await claudeCodeFileFacts(modern);
  if ('error' in now && (now.error === 'ENOENT' || old.size === 0)) return legacy;
  const present = 'error' in now ? undefined : now;
  if (old.size === 0) {
    return present && process.platform === 'linux' && present.file && present.size === 0 && !present.writable && present.links === 1 ? legacy : modern;
  }
  if (present && (!present.file || present.size === 0)) return legacy;
  const entries = await claudeCodeDirectoryEntries(dirname(legacy));
  return (typeof entries === 'string' ? entries === 'ENOENT' : !entries.some((entry) => entry.name === basename(legacy))) ? modern : legacy;
}

/** Claude Code's own configuration root (`CLAUDE_CONFIG_DIR`, else `~/.claude`). */
export const claudeCodeConfigurationRoot = (place: ClaudeCodeConfigurationPlace) => claudeCodeConfigurationPlaces(place).root;

