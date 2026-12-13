// ------------------------------------------------------------------------------------------------
//                mcpbBundles.ts - A plugin's MCP bundles (.mcpb, .dxt), read as Claude Code reads them (checklist 6)
// ------------------------------------------------------------------------------------------------
// A plugin's manifest may name an MCP bundle: a zip archive whose `manifest.json` declares one stdio
// server (`server.mcp_config`). Claude Code reads the archive with its own reader on Node's zlib (`Zer`)
// and fills the server with `getMcpConfigForManifest` before the plugin MCP server expansion
// (configurationFiles.ts): this platform's `platform_overrides`, then `${__dirname}` (where it extracts
// the bundle), `${pathSeparator}`, `${/}`, `${HOME}`, `${DESKTOP}`, `${DOCUMENTS}`, `${DOWNLOADS}` and
// each `${user_config.KEY}`. The provider reads only the manifest, in place and never extracted, and
// fills the same; the extraction directory and the options are left as written, for Claude's report to
// place (an option it cannot place is untraced). A bundle at a URL, or one it cannot read, is untraced.

import { constants } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { inflateRaw } from 'node:zlib';

import { claudeCodeParseJson, claudeHome, type ClaudeCodeConfigurationPlace } from './configurationReads.js';
import { copyCredentialOrigins, recordCredentialFieldOrigins, type CredentialOriginSpan } from './credentialProvenance.js';
import { claudeCodeFileOperation } from './fileAccess.js';
import { copyCredentialFieldSpelling, credentialFieldSpelling, type CredentialSpelling } from './credentialSpellings.js';
import { isNativeRecord, nativeRecord, nativeString, type NativeRecord } from './sdk/contracts.js';

const inflate = promisify(inflateRaw);
const ABSENT = new Set(['ENOENT', 'ENOTDIR']);
/** Past this, a part of an archive (its central directory, its manifest) is not read: a manifest is a few kilobytes. */
const PART_BYTES_LIMIT = 64 << 20;
const [END, LOCATOR, END64, CENTRAL] = [0x06054b50, 0x07064b50, 0x06064b50, 0x02014b50];
/** How far from its end Claude's reader looks for the end of the central directory. */
const END_SEARCH = 65557;

/** What Claude Code treats as a bundle among a manifest's `mcpServers` sources (`AG`). */
export const claudeCodeIsBundle = (source: string) => source.endsWith('.mcpb') || source.endsWith('.dxt');

export type ClaudeCodeBundleServer = Readonly<{ name: string; definition: NativeRecord; sensitive: ReadonlySet<string> }>;

async function readAt(handle: FileHandle, position: number, length: number): Promise<Buffer> {
  if (length < 0 || length > PART_BYTES_LIMIT) throw new RangeError('An archive part is out of bounds.');
  const buffer = Buffer.alloc(length);
  if ((await handle.read(buffer, 0, length, position)).bytesRead !== length) throw new RangeError('The archive ends early.');
  return buffer;
}

const u64 = (buffer: Buffer, at: number) => buffer.readUInt32LE(at) + buffer.readUInt32LE(at + 4) * 2 ** 32;

/** The last entry named `wanted`, found and inflated as Claude's reader does (zip64 included); undefined when there is none. */
async function archiveEntry(handle: FileHandle, size: number, wanted: string): Promise<Buffer | undefined> {
  const start = Math.max(0, size - END_SEARCH);
  const tail = await readAt(handle, start, size - start);
  let at = tail.length - 22;
  while (at >= 0 && tail.readUInt32LE(at) !== END) at -= 1;
  if (at < 0) throw new RangeError('Not a zip archive.');
  const end = start + at;
  let [count, directory, zip64] = [tail.readUInt16LE(at + 8), tail.readUInt32LE(at + 16), false];
  if ((directory === 0xffffffff || count === 0xffff) && end >= 20) {
    const locator = await readAt(handle, end - 20, 20);
    const record = locator.readUInt32LE(0) === LOCATOR ? locator.readUInt32LE(8) : undefined;
    const header = record !== undefined && record + 56 <= size ? await readAt(handle, record, 56) : undefined;
    if (header?.readUInt32LE(0) === END64) [zip64, count, directory] = [true, header.readUInt32LE(32), header.readUInt32LE(48)];
  }
  const central = await readAt(handle, directory, end - directory);
  let found: { method: number; compressed: number; original: number; offset: number } | undefined;
  for (let index = 0, entry = 0; index < count; index += 1) {
    if (entry + 46 > central.length || central.readUInt32LE(entry) !== CENTRAL) throw new RangeError('A broken central directory.');
    const [flags, method, names, extras, comments] = [8, 10, 28, 30, 32].map((offset) => central.readUInt16LE(entry + offset)) as [number, number, number, number, number];
    const named = entry + 46;
    if (named + names > central.length) throw new RangeError('A broken central directory.');
    const bytes = central.subarray(named, named + names);
    const name = flags & 0x800 ? new TextDecoder().decode(bytes) : bytes.toString('latin1');
    let [compressed, original, offset] = [central.readUInt32LE(entry + 20), central.readUInt32LE(entry + 24), central.readUInt32LE(entry + 42)];
    if (zip64 && compressed === 0xffffffff) {
      const [first, last] = [named + names, named + names + extras];
      let field = first;
      while (field + 4 <= last && central.readUInt16LE(field) !== 1) field += 4 + central.readUInt16LE(field + 2);
      if (field + 28 > last) throw new RangeError('A broken zip64 field.');
      [original, compressed, offset] = [u64(central, field + 4), u64(central, field + 12), u64(central, field + 20)];
    }
    entry = named + names + extras + comments;
    if (name === wanted) found = { method, compressed, original, offset };
  }
  if (!found) return undefined;
  const local = await readAt(handle, found.offset, 30);
  const data = await readAt(handle, found.offset + 30 + local.readUInt16LE(26) + local.readUInt16LE(28), found.compressed);
  if (found.method === 0 && found.compressed === found.original) return data;
  if (found.method !== 8 || found.original > PART_BYTES_LIMIT) throw new RangeError('An entry Claude Code cannot read.');
  return found.compressed === 0 && found.original === 0 ? data : inflate(data, { maxOutputLength: Math.max(found.original, 1) });
}

/** Where a bundle is read for: Claude's environment, and the account home its `os.homedir()` gives without HOME. */
type BundlePlace = Pick<ClaudeCodeConfigurationPlace, 'env' | 'accountHome' | 'parsed'>;

/** The directories Claude fills in (`Et`), for the home Claude Code runs with. */
function systemDirectories(place: BundlePlace): Record<string, string> {
  const { env } = place;
  const home = claudeHome(place);
  if (home === undefined) return {};
  if (process.platform === 'win32') {
    const profile = env.USERPROFILE || home;
    return { HOME: home, DESKTOP: join(profile, 'Desktop'), DOCUMENTS: join(profile, 'Documents'), DOWNLOADS: join(profile, 'Downloads') };
  }
  const own = { HOME: home, DESKTOP: join(home, 'Desktop'), DOCUMENTS: join(home, 'Documents'), DOWNLOADS: join(home, 'Downloads') };
  if (process.platform !== 'linux') return own;
  return { ...own, DESKTOP: env.XDG_DESKTOP_DIR || own.DESKTOP, DOCUMENTS: env.XDG_DOCUMENTS_DIR || own.DOCUMENTS,
    DOWNLOADS: env.XDG_DOWNLOAD_DIR || own.DOWNLOADS };
}

type BundleValues = Readonly<Record<string, string>>;

/** How many UTF-16 units String.replace inserts for an ungrouped match and a replacement string. */
function insertedWidth(text: string, at: number, length: number, replacement: string): number {
  const special: Readonly<Record<string, number>> = { '$': 1, '&': length, '`': at, "'": text.length - at - length };
  return replacement.length + [...replacement.matchAll(/\$([$&`'])/gu)]
    .reduce((width, match) => width + special[match[1]!]! - 2, 0);
}

function fillString(value: string, values: BundleValues, written: CredentialSpelling | undefined) {
  let text = value;
  let origins: readonly CredentialOriginSpan[] | undefined = written
    ? [{ kind: 'literal', start: 0, end: text.length, source: text, from: 0, written }] : undefined;
  for (const [key, replacement] of Object.entries(values)) {
    const pattern = new RegExp(`\\$\\{${key}\\}`, 'g');
    if (origins) {
      const kept: CredentialOriginSpan[] = [];
      let from = 0;
      let at = 0;
      for (const match of text.matchAll(pattern)) {
        kept.push(...copyCredentialOrigins(origins, from, match.index, at));
        at += match.index - from + insertedWidth(text, match.index, match[0].length, replacement);
        from = match.index + match[0].length;
      }
      kept.push(...copyCredentialOrigins(origins, from, text.length, at));
      origins = kept;
    }
    text = text.replace(pattern, replacement);
  }
  return { text, origins };
}

/** `value` with the substitutions of `getMcpConfigForManifest`, retaining each string's own file positions. */
function filled(value: unknown, values: BundleValues): unknown {
  if (!Array.isArray(value) && !isNativeRecord(value)) return value;
  const origins = new Map<string, readonly CredentialOriginSpan[]>();
  const field = (key: string, entry: unknown): unknown => {
    if (typeof entry !== 'string') return filled(entry, values);
    const skip = Array.isArray(value) && /^\$\{user_config\.[^}]+\}$/u.test(entry);
    const rendered = fillString(entry, skip ? {} : values, credentialFieldSpelling(value, key));
    if (rendered.origins) origins.set(key, rendered.origins);
    return rendered.text;
  };
  const result = Array.isArray(value) ? value.map((entry, index) => field(String(index), entry))
    : Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, field(key, entry)]));
  for (const [key, spans] of origins) recordCredentialFieldOrigins(result, key, spans);
  return result;
}

/** A bundle manifest's server, as Claude fills it: only the fields its manifest schema keeps (a command, its args and env). */
function bundleServer(manifest: NativeRecord, place: BundlePlace): ClaudeCodeBundleServer | undefined {
  const name = nativeString(manifest.name);
  const base = nativeRecord(manifest.server).mcp_config;
  if (!name || !isNativeRecord(base) || typeof base.command !== 'string') return undefined;
  const override = nativeRecord(nativeRecord(base.platform_overrides)[process.platform]);
  const config = { command: override.command || base.command, args: override.args || base.args, env: override.env || base.env };
  const definition = Object.fromEntries(Object.entries(config).filter((entry) => entry[1] !== undefined));
  copyCredentialFieldSpelling(override.command ? override : base, definition, 'command');
  const values = { pathSeparator: '/', '/': '/', ...systemDirectories(place) };
  const sensitive = Object.entries(nativeRecord(manifest.user_config)).flatMap(([key, option]) => (nativeRecord(option).sensitive === true ? [key] : []));
  return { name, definition: nativeRecord(filled(definition, values)), sensitive: new Set(sensitive) };
}

/**
 * The bundle a plugin's manifest names (`source`, beside the plugin's root `path`): its server, or `untraced` when it is at a URL
 * (Claude downloads it) or the provider cannot read it as Claude would. A missing bundle is absent: Claude starts no server from it.
 */
export async function claudeCodeReadBundle(path: string, source: string, place: BundlePlace):
  Promise<Readonly<{ server?: ClaudeCodeBundleServer; untraced: boolean }>> {
  if (source.startsWith('http://') || source.startsWith('https://')) return { untraced: true };
  const file = join(path, source);
  const read = await claudeCodeFileOperation<BundleManifest>(`bundle\0${file}`, () => bundleManifest(file), { kind: 'absent' });
  if (read.kind !== 'manifest') return { untraced: read.kind === 'unreadable' };
  try {
    const manifest: unknown = claudeCodeParseJson(new TextDecoder().decode(read.bytes), place);
    const server = isNativeRecord(manifest) ? bundleServer(manifest, place) : undefined;
    return server ? { server, untraced: false } : { untraced: true };
  } catch {
    return { untraced: true };
  }
}

type BundleManifest = Readonly<{ kind: 'manifest'; bytes: Buffer } | { kind: 'absent' } | { kind: 'unreadable' }>;

/** A bundle's `manifest.json` bytes, as Claude's reader finds and inflates them. */
async function bundleManifest(file: string): Promise<BundleManifest> {
  let handle: FileHandle;
  try {
    handle = await open(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  } catch (error) {
    return ABSENT.has((error as NodeJS.ErrnoException).code ?? '') ? { kind: 'absent' } : { kind: 'unreadable' };
  }
  try {
    const facts = await handle.stat();
    const bytes = facts.isFile() ? await archiveEntry(handle, facts.size, 'manifest.json') : undefined;
    return bytes ? { kind: 'manifest', bytes } : { kind: 'unreadable' };
  } catch {
    return { kind: 'unreadable' };
  } finally {
    await handle.close();
  }
}
