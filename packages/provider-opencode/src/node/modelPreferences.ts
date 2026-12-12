// ------------------------------------------------------------------------------------------------
//                modelPreferences.ts - The models a member marked or used in OpenCode's own model picker
// ------------------------------------------------------------------------------------------------

import { join } from 'node:path';

import { readOpenCodeFileBounded } from './boundedFile.js';

import { nativeRecord } from './events/types.js';
import { decodeOpenCodeNative, joinOpenCodeRaw, type OpenCodeNative, type OpenCodeRawText } from './raw.js';

const PREFERENCES_MAX_BYTES = 256 * 1_024;
const PREFERENCES_MAX = 200;

function refs(value: OpenCodeNative | undefined): readonly OpenCodeRawText[] {
  return (Array.isArray(value) ? value.slice(0, PREFERENCES_MAX) : []).flatMap((entry) => {
    const model = nativeRecord(entry);
    return typeof model?.providerID === 'string' && typeof model.modelID === 'string' && model.providerID && model.modelID
      ? [joinOpenCodeRaw([model.providerID, model.modelID], '/')] : [];
  });
}

/**
 * OpenCode 2.2.5 exposes no favorites or recents over its server; its terminal UI keeps them in
 * `model.json` in OpenCode's state directory (`{ favorite, recent }`, each `{ providerID, modelID }`).
 * Favorites come first, then recents, each in OpenCode's own order; a missing file is none. Undefined when it could not
 * be read by `signal` (anything but a regular file of at most 256 KiB, a link, or a file system that does not answer).
 */
export async function readOpenCodeModelPreferences(stateDirectory: string, signal?: AbortSignal): Promise<readonly OpenCodeRawText[] | undefined> {
  const read = await readOpenCodeFileBounded(join(stateDirectory, 'model.json'), PREFERENCES_MAX_BYTES, signal, { noFollow: true });
  if (read.kind === 'missing') return [];
  if (read.kind === 'unread') return undefined;
  try {
    const state = nativeRecord(decodeOpenCodeNative(read.text));
    return [...new Set([...refs(state?.favorite), ...refs(state?.recent)])].slice(0, PREFERENCES_MAX);
  } catch {
    return [];
  }
}
