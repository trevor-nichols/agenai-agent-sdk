// ------------------------------------------------------------------------------------------------
//                version.ts - Reported harness releases and installed package manifests - Dependencies: zod
// ------------------------------------------------------------------------------------------------

import { z } from 'zod/v4';

/** A harness release as the harness or its caller reports it. Readers report it and never compare it. */
export const HarnessVersionSchema = z.string().min(1).max(128)
  .refine((value) => value === value.trim() && !/[\p{Cc}\p{Cf}]/u.test(value));

const MANIFEST_CHARACTERS = 65_536;
const MANIFEST_SEARCH_DEPTH = 8;

function missing(error: unknown): boolean {
  return error !== null && typeof error === 'object' && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR');
}

/**
 * The installed release of `name`, read from the nearest manifest with that name above its resolved entry.
 * `read` returns a file's text, as `readFile` from `node:fs/promises` does.
 */
export async function installedPackageVersion(entry: string, name: string,
  read: (file: URL, encoding: 'utf8') => Promise<string>): Promise<string> {
  let directory = new URL('./', entry);
  for (let depth = 0; depth < MANIFEST_SEARCH_DEPTH; depth += 1) {
    let text: string | undefined;
    try { text = await read(new URL('package.json', directory), 'utf8'); }
    catch (error) { if (!missing(error)) throw error; }
    if (text !== undefined) {
      if (text.length > MANIFEST_CHARACTERS) throw new Error('Package manifest exceeds its read budget');
      const manifest: unknown = JSON.parse(text);
      if (manifest !== null && typeof manifest === 'object' && 'name' in manifest && manifest.name === name) {
        return HarnessVersionSchema.parse('version' in manifest ? manifest.version : undefined);
      }
    }
    const parent = new URL('../', directory);
    if (parent.href === directory.href) break;
    directory = parent;
  }
  throw new Error(`No ${name} manifest encloses its resolved entry`);
}
