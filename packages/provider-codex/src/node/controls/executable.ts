// ------------------------------------------------------------------------------------------------
//                executable.ts - Detect replacement of the selected launch file during consent
// ------------------------------------------------------------------------------------------------

import { realpathSync, statSync } from 'node:fs';
import { resolve } from 'node:path';

import { resolveCodexBinaryPath } from '../binary.js';
import type { CodexAppServerProcessReadinessOptions } from '../processProbe.js';

/** A host-owned spawner may have no file on disk. Its revision belongs to readAuthority. */
export function codexExecutableRevision(options: CodexAppServerProcessReadinessOptions, workingDirectory: string): string {
  const binary = resolveCodexBinaryPath({ ...options, workingDirectory });
  if (options.spawner) return JSON.stringify(['host', binary]);
  if (!binary) throw new Error('instance_unavailable');
  const path = realpathSync.native(resolve(workingDirectory, binary));
  const stat = statSync(path, { bigint: true });
  if (!stat.isFile()) throw new Error('instance_unavailable');
  return JSON.stringify([path, ...[stat.dev, stat.ino, stat.size, stat.ctimeNs].map(String)]);
}
