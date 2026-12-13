// ------------------------------------------------------------------------------------------------
//                projectMcpFiles.ts - The `.mcp.json` files Claude Code's project scope reads, and the servers they define
// ------------------------------------------------------------------------------------------------
// Claude Code reads its project scope from the `.mcp.json` of each directory from where it was launched (the real path of
// its working directory, in NFC; `--project-config-root`, which the provider never passes, would replace it) up to, but not
// including, the filesystem root. It reads them root first, so the nearest file wins a server name (2.1.328 byte 299017725,
// 2.1.332 byte 320535075). It skips an automount root (one `CLAUDE_CODE_AUTOMOUNT_ROOTS` lists, or on Linux a top-level autofs
// mount) and a directory inside a connector-downloads folder or inside its cloud browser's downloads root. 2.1.332 keeps
// reading a downloads folder that a git repository holds, and adds a desktop browser root; a directory is skipped only where
// both releases skip it, since reading a file Claude skips can only learn more.

import { statfs } from 'node:fs/promises';
import { delimiter, dirname, isAbsolute, join, normalize, parse, resolve } from 'node:path';

import {
  claudeCodeConfigurationPlaces, claudeCodeDirectoryEntries, claudeCodePathKind, claudeCodeReadJson, claudeCodeReadText, claudeCodeRealPath,
  type ClaudeCodeConfigurationPlace,
} from './configurationReads.js';
import { claudeCodeFileOperation } from './fileAccess.js';
import { isNativeRecord, nativeRecord, type NativeRecord } from './nativeRecords.js';

/** A cloud session's user-data folder, which holds its connector and browser downloads: an absolute host path, outside any session's home. */
export const CLAUDE_CODE_USER_DATA_DIRECTORY = '/mnt/user-data';
const BROWSER_DOWNLOADS = `${CLAUDE_CODE_USER_DATA_DIRECTORY}/browser-downloads`;
const CONNECTOR_DOWNLOADS = `${CLAUDE_CODE_USER_DATA_DIRECTORY}/connector-downloads`;
/** What Claude Code ignores in a folder's name: zero-width and bidirectional controls. */
const INVISIBLE = /[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/g;
const FOLDER = /^connector-downloads[. ]*(?::.*)?$/;
const DOWNLOADED = /^(download-[0-9a-f]{8}(-\d+)?(\.[^./\\]*)?|\..+\.from\.json|\.download-[0-9a-f]{8}(-\d+)?(\.[^./\\]*)?\.part)$/;
const AUTOFS = 391;

/** A path segment as Claude Code compares it: lower case, `ſ` as `s`, invisible characters out, a stream and trailing dots or spaces off. */
function segment(text: string): string {
  const lower = text.toLowerCase().replace(/\u0131/g, 'i').replace(/\u017f/g, 's');
  return lower.replace(INVISIBLE, '').replace(/:.*$/, '').replace(/[. ]+$/, '') || lower;
}

const connectorFolder = (name: string) => name.length >= 'connector-downloads'.length && FOLDER.test(name.toLowerCase().replaceAll('\u017f', 's').replace(INVISIBLE, ''));

/** A folder Claude Code's connectors saved into: one holding a downloaded file, or whose `.gitignore` ignores everything. */
async function savedInto(folder: string, place: ClaudeCodeConfigurationPlace): Promise<boolean> {
  const listed = await claudeCodeDirectoryEntries(folder);
  if (typeof listed === 'string') return false;
  if (listed.some((entry) => DOWNLOADED.test(entry.name))) return true;
  const ignore = await claudeCodeReadText(join(folder, '.gitignore'), { ...place, onUnreadable: undefined });
  return ignore !== undefined && Buffer.byteLength(ignore) <= 3 && ['*', '*\n', '*\r\n'].includes(ignore);
}

/** A folder under Claude Code's per-project state: `<config>/projects/<name>.<16 hex>/<folder>`. */
function projectState(folder: string, place: ClaudeCodeConfigurationPlace): boolean {
  const { root } = claudeCodeConfigurationPlaces(place);
  if (!root) return false;
  const base = normalize(join(root, 'projects')).split(/[\\/]/).map(segment);
  const parts = folder.split(/[\\/]/).map((part) => part.slice(0, 255));
  return parts.length === base.length + 2 && base.every((part, index) => part === segment(parts[index]!)) && /\.[0-9a-f]{16}$/.test(segment(parts.at(-2)!));
}

/** `path` and each directory above it, up to but not including the filesystem root (`path` must be absolute). */
function* ancestors(path: string): Generator<string> {
  for (let directory = path, parent = dirname(directory); parent !== directory; directory = parent, parent = dirname(directory)) yield directory;
}

/**
 * `path` and each directory above it, up to and including the filesystem root: where Claude Code's Git root lookup looks for a
 * `.git` (`ae`, 2.1.328 byte 283728637, 2.1.332 byte 305747905), the root last. The project files walk stops below the root.
 */
export function* claudeCodeGitMarkerDirectories(path: string): Generator<string> {
  yield* ancestors(path);
  yield parse(path).root;
}

/**
 * Whether a Git repository holds `path`, as Claude Code's lookup finds it: `none` when no directory up to and including the root
 * has a `.git` that is a directory or a file (one that is a link resolving to nothing is skipped, as Claude's marker check skips
 * it), else `repository` with its root. An automount root Claude may skip, and a relative path, leave it undecided (undefined).
 */
export async function claudeCodeRepository(path: string, env: Readonly<Record<string, string | undefined>> = {}):
  Promise<Readonly<{ kind: 'none' } | { kind: 'repository'; root: string }> | undefined> {
  if (!isAbsolute(path)) return undefined;
  let undecided = false;
  for (const directory of claudeCodeGitMarkerDirectories(path)) {
    if (await automountRoot(directory, env)) undecided = true;
    const marker = await claudeCodePathKind(join(directory, '.git'));
    if (marker === 'directory' || marker === 'file') return { kind: 'repository', root: directory };
  }
  return undecided ? undefined : { kind: 'none' };
}

/** Claude Code's launch directory: the real path of its working directory (as the process it starts in resolves it), in NFC (`Nzi`). */
export async function claudeCodeLaunchDirectory(place: Pick<ClaudeCodeConfigurationPlace, 'cwd'>): Promise<string | undefined> {
  if (place.cwd === undefined) return undefined;
  const cwd = resolve(place.cwd);
  return (await claudeCodeRealPath(cwd) ?? cwd).normalize('NFC');
}

/** Whether Claude Code skips `directory` as a connector-downloads folder or one inside its cloud browser's downloads root. */
async function downloads(directory: string, place: ClaudeCodeConfigurationPlace): Promise<boolean> {
  const normalized = normalize(directory);
  if (normalized === BROWSER_DOWNLOADS || normalized.startsWith(`${BROWSER_DOWNLOADS}/`)) return true;
  const parts = resolve(directory).split(/[\\/]/);
  for (const [index, part] of parts.entries()) {
    if (!connectorFolder(part)) continue;
    const folder = parts.slice(0, index + 1).join('/');
    if (folder === CONNECTOR_DOWNLOADS || projectState(folder, place)
      || await savedInto(folder, place) && (await claudeCodeRepository(folder, place.env))?.kind === 'none') return true;
  }
  return false;
}

/** Whether Claude Code skips `directory` as an automount root. */
async function automountRoot(directory: string, env: Readonly<Record<string, string | undefined>>): Promise<boolean> {
  if (env.CLAUDE_CODE_AUTOMOUNT_ROOTS?.split(delimiter).some((root) => isAbsolute(root) && resolve(root) === directory)) return true;
  if (process.platform !== 'linux' || directory === '/' || dirname(directory) !== '/') return false;
  return await claudeCodeFileOperation(`statfs\0${directory}`, () => statfs(directory).then((facts) => facts.type, () => undefined), undefined) === AUTOFS;
}

/** The `.mcp.json` files Claude Code's project scope reads, root first. */
export async function claudeCodeProjectMcpFiles(place: ClaudeCodeConfigurationPlace): Promise<readonly string[]> {
  const start = await claudeCodeLaunchDirectory(place);
  if (start === undefined) return [];
  const directories: string[] = [];
  for (const directory of ancestors(start)) {
    if (await downloads(directory, place)) continue;
    if (!await automountRoot(directory, place.env)) directories.push(directory);
  }
  return directories.reverse().map((directory) => join(directory, '.mcp.json'));
}

/**
 * The project scope's definitions, in one read, the nearest file's first: Claude reads and expands each, and of a name it loads the
 * nearest its schema accepts, which a definition alone does not always tell, so none is dropped.
 */
export async function claudeCodeProjectServers(place: ClaudeCodeConfigurationPlace): Promise<readonly (readonly [string, NativeRecord])[]> {
  const documents = await Promise.all((await claudeCodeProjectMcpFiles(place)).map((file) => claudeCodeReadJson(file, place)));
  return documents.reverse().flatMap((document) => Object.entries(nativeRecord(document?.mcpServers))
    .flatMap(([name, definition]) => (isNativeRecord(definition) ? [[name, definition] as const] : [])));
}
