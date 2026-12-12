// ------------------------------------------------------------------------------------------------
//                sessionStorage.ts - Read the native workspace of a persisted Grok fork source
// ------------------------------------------------------------------------------------------------

import { constants } from 'node:fs';
import { lstat, open, opendir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { recordGrokBuildValue } from './nativeShape.js';

const MAX_SUMMARY_BYTES = 1_048_576;

/** Grok's workspace directory may have a hashed name. Its summary retains the complete cwd. */
export async function findGrokBuildStoredWorkspace(input: {
  readonly env: Readonly<Record<string, string>>;
  readonly cwd: string;
  readonly sessionId: string;
  readonly matches: (value: unknown) => value is string;
  readonly signal?: AbortSignal;
}): Promise<string | undefined> {
  const root = resolve(input.cwd, input.env.GROK_HOME ?? join(input.env.HOME ?? homedir(), '.grok'), 'sessions');
  const workspaces = await opendir(root).catch(() => undefined);
  if (!workspaces) return undefined;
  for await (const directory of workspaces) {
    input.signal?.throwIfAborted();
    if (!directory.isDirectory()) continue;
    const sessionDirectory = join(root, directory.name, input.sessionId);
    const stat = await lstat(sessionDirectory).catch(() => undefined);
    if (!stat?.isDirectory()) continue;
    const file = await open(join(sessionDirectory, 'summary.json'),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => undefined);
    if (!file) continue;
    try {
      const summary = await file.stat();
      if (!summary.isFile() || summary.size > MAX_SUMMARY_BYTES) continue;
      const data = Buffer.alloc(summary.size + 1);
      const { bytesRead } = await file.read(data);
      if (bytesRead !== summary.size) continue;
      const info = recordGrokBuildValue(recordGrokBuildValue(JSON.parse(data.subarray(0, bytesRead).toString())).info);
      if (info.id === input.sessionId && input.matches(info.cwd)) return info.cwd;
    } catch (error) {
      input.signal?.throwIfAborted();
      if (!(error instanceof SyntaxError) && !(error instanceof Error && 'code' in error)) throw error;
    } finally {
      await file.close();
    }
  }
  return undefined;
}
