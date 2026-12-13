// ------------------------------------------------------------------------------------------------
//                boundedFile.ts - Reading a file OpenCode reads, never stalled by a FIFO or a hung mount (item 6) - Dependencies: none
// ------------------------------------------------------------------------------------------------

import { constants, type Dirent } from 'node:fs';
import { open, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';

/** A file's text; `missing` when there is none (which OpenCode reads as empty); `unread` when it could not be read in time. */
export type OpenCodeFileRead = Readonly<{ kind: 'text'; text: string }> | Readonly<{ kind: 'missing' }> | Readonly<{ kind: 'unread' }>;

const UNREAD: OpenCodeFileRead = Object.freeze({ kind: 'unread' });

/** `work`'s answer, or `ended` once `signal` ends first: a file system that never answers leaves its call behind, never the caller. */
export async function openCodeBoundedBy<T>(work: Promise<T>, signal: AbortSignal | undefined, ended: T): Promise<T> {
  if (!signal) return work;
  if (signal.aborted) return ended;
  const stopped = Promise.withResolvers<T>();
  const end = () => stopped.resolve(ended);
  signal.addEventListener('abort', end, { once: true });
  try {
    return await Promise.race([work, stopped.promise]);
  } finally {
    signal.removeEventListener('abort', end);
  }
}

/**
 * Reads a regular file of at most `maxBytes`. It is opened without blocking, so a FIFO or a device is refused rather
 * than waited on, and the read ends with `signal` (a deadline, a teardown) whatever the file system does: a mount that
 * never answers leaves its read behind, never the caller. A raw file is read as `latin1`, one character per byte.
 */
export async function readOpenCodeFileBounded(path: string, maxBytes: number, signal?: AbortSignal,
  options: Readonly<{ noFollow?: boolean; encoding?: 'utf8' | 'latin1' }> = {}): Promise<OpenCodeFileRead> {
  if (signal?.aborted) return UNREAD;
  const read = (async (): Promise<OpenCodeFileRead> => {
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | (options.noFollow ? constants.O_NOFOLLOW : 0));
      const stats = await handle.stat();
      if (!stats.isFile() || stats.size > maxBytes) return UNREAD;
      // At most one byte past the bound is read, however the file grew since `stat`.
      const buffer = Buffer.alloc(maxBytes + 1);
      let length = 0;
      for (let read = 1; read > 0 && length < buffer.length && !signal?.aborted; length += read) {
        ({ bytesRead: read } = await handle.read(buffer, length, buffer.length - length, length));
      }
      return length > maxBytes || signal?.aborted ? UNREAD : { kind: 'text', text: buffer.toString(options.encoding ?? 'utf8', 0, length) };
    } catch (error) {
      return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT' ? { kind: 'missing' } : UNREAD;
    } finally {
      await handle?.close().catch(() => undefined);
    }
  })();
  return openCodeBoundedBy(read, signal, UNREAD);
}

/**
 * A directory's entries, the listing ended with `signal` as a read is: none when there is no such directory, `undefined`
 * when it exists but cannot be listed (a library may still open an entry by name) or not in time.
 */
export async function listOpenCodeDirectoryBounded(path: string, signal?: AbortSignal): Promise<readonly Dirent[] | undefined> {
  if (signal?.aborted) return undefined;
  const listing = readdir(path, { withFileTypes: true })
    .catch((error: NodeJS.ErrnoException): Dirent[] | undefined => (error.code === 'ENOENT' || error.code === 'ENOTDIR' ? [] : undefined));
  return openCodeBoundedBy(listing, signal, undefined);
}

/**
 * A directory's subdirectories as a reader opening them by path finds them: each directory, and each symbolic link
 * whose target is one (a link's `Dirent` says only `isSymbolicLink()`), every target looked up at once by `signal`, as
 * the listing is. Undefined, as a listing is, when the directory cannot be listed in time; a link not answered in time
 * is `unanswered`.
 */
export async function listOpenCodeSubdirectoriesBounded(path: string, signal?: AbortSignal):
  Promise<Readonly<{ names: readonly string[]; unanswered: number }> | undefined> {
  const entries = await listOpenCodeDirectoryBounded(path, signal);
  if (entries === undefined) return undefined;
  const directories = await Promise.all(entries.map(async (entry) => entry.isDirectory() || (entry.isSymbolicLink()
    && await openCodeBoundedBy(stat(join(path, entry.name)).then((target) => target.isDirectory(), () => false), signal, undefined))));
  return { names: entries.filter((_, index) => directories[index] === true).map((entry) => entry.name),
    unanswered: directories.filter((directory) => directory === undefined).length };
}
