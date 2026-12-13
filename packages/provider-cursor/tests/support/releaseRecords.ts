// ------------------------------------------------------------------------------------------------
//                releaseRecords.ts - The installed Cursor SDK's release and its bundle chunks
// ------------------------------------------------------------------------------------------------

import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const cursorSdkRoot = () => join(dirname(fileURLToPath(import.meta.resolve('@cursor/sdk'))), '../..');
export const installedCursorRelease = (): string => JSON.parse(readFileSync(join(cursorSdkRoot(), 'package.json'), 'utf8')).version;

// The bundle chunk whose code contains `marker`; chunk names change between releases.
export function cursorChunk(marker: string) {
  const directory = join(cursorSdkRoot(), 'dist/esm');
  const chunks = readdirSync(directory).filter((name) => name.endsWith('.js') && name !== 'index.js'
    && readFileSync(join(directory, name), 'utf8').includes(marker));
  if (chunks.length !== 1) throw new Error(`Expected one Cursor SDK chunk containing ${marker}, found ${chunks.join(', ') || 'none'}.`);
  return join(directory, chunks[0]!);
}
