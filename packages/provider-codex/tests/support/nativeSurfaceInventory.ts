// ------------------------------------------------------------------------------------------------
//                nativeSurfaceInventory.ts - One disposition per element of Codex's native surface (D29) - Dependencies: nativeSurface dispositions
// ------------------------------------------------------------------------------------------------

import { CODEX_RECORDED_RELEASES, readCodexRelease } from './codexReleases.js';
import { CODEX_CLIENT_REQUEST_DISPOSITIONS } from './nativeSurfaceClientRequests.js';
import type { CodexNativeSurfaceEntry } from './nativeSurfaceEntries.js';
import { CODEX_NATIVE_SURFACE_KINDS, codexDefinitionFields, type CodexNativeSurface, type CodexNativeSurfaceKind } from './nativeSurfaceSchema.js';
import {
  CODEX_CLIENT_CAPABILITY_DISPOSITIONS,
  CODEX_CLIENT_NOTIFICATION_DISPOSITIONS,
  CODEX_SERVER_NOTIFICATION_DISPOSITIONS,
  CODEX_SERVER_REQUEST_DISPOSITIONS,
} from './nativeSurfaceServerMessages.js';
import { CODEX_THREAD_REQUEST_DISPOSITIONS } from './nativeSurfaceThreadRequests.js';

export { CODEX_NATIVE_SURFACE_STATUSES, type CodexNativeSurfaceEntry, type CodexNativeSurfaceStatus } from './nativeSurfaceEntries.js';

/** Every disposition, in the order the kinds are listed. */
export const CODEX_NATIVE_SURFACE_INVENTORY: readonly CodexNativeSurfaceEntry[] = [
  ...CODEX_THREAD_REQUEST_DISPOSITIONS,
  ...CODEX_CLIENT_REQUEST_DISPOSITIONS,
  ...CODEX_SERVER_REQUEST_DISPOSITIONS,
  ...CODEX_SERVER_NOTIFICATION_DISPOSITIONS,
  ...CODEX_CLIENT_NOTIFICATION_DISPOSITIONS,
  ...CODEX_CLIENT_CAPABILITY_DISPOSITIONS,
];

/** The surface recorded from `release`'s generated schema (`releases/<release>/surface.json`). */
export function recordedCodexNativeSurface(release: string): CodexNativeSurface & Readonly<{ source: string }> {
  return {
    ...readCodexRelease<Omit<CodexNativeSurface, 'definitionFields'> & { source: string }>(release, 'surface.json'),
    definitionFields: codexDefinitionFields(readCodexRelease(release, 'ServerNotification.schema.json'), readCodexRelease(release, 'ServerRequest.schema.json')),
  };
}

export type CodexRecordedSurfaces = CodexNativeSurface & Readonly<{ source: string; releasesOf: (kind: CodexNativeSurfaceKind, name: string) => readonly string[] }>;

/** Every recorded release's surface in one, so each element any of them declares has its disposition, and the releases each is in. */
export function recordedCodexNativeSurfaces(): CodexRecordedSurfaces {
  const recorded = CODEX_RECORDED_RELEASES.map((release) => [release, recordedCodexNativeSurface(release)] as const);
  const union = (pick: (surface: CodexNativeSurface) => readonly string[]) => [...new Set(recorded.flatMap(([, surface]) => pick(surface)))].sort();
  const all = <Key extends string>(keys: readonly Key[], pick: (surface: CodexNativeSurface, key: Key) => readonly string[]) => {
    const merged = {} as Record<Key, readonly string[]>;
    for (const key of keys) merged[key] = union((surface) => pick(surface, key));
    return merged;
  };
  return {
    source: `Recorded from the generated schema of each release in \`tests/support/releases/\` (codex-cli ${CODEX_RECORDED_RELEASES.join(', ')}).`
      + ' An element only some releases declare names them.',
    surface: all(CODEX_NATIVE_SURFACE_KINDS, (surface, kind) => surface.surface[kind]),
    experimental: all(['client_request', 'server_request'], (surface, kind) => surface.experimental[kind]),
    definitionFields: all(['server_request', 'server_notification'], (surface, kind) => surface.definitionFields[kind]),
    releasesOf: (kind, name) => recorded.flatMap(([release, surface]) => surface.surface[kind].includes(name) ? [release] : []),
  };
}
