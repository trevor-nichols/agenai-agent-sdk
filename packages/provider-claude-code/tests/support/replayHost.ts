// ------------------------------------------------------------------------------------------------
//                replayHost.ts - A replay's fixed view of the host paths outside its throwaway home (checklist 12)
// ------------------------------------------------------------------------------------------------
// A replay's HOME, configuration directory and working directory are throwaway, but the provider also
// reads absolute host paths no HOME relocates: a cloud session's token files and user-data folder, and
// the managed configuration folder's default. A host can make one of those reads fail in one run and not the next
// (macOS mounts `/home` through its automounter), and an unreadable one is rightly reported, so a
// replay must not depend on them. Loaded by support/replay.ts, this maps every such path to one that
// never exists before any read reaches the host: each replay process sees them absent, the same way
// every time. tests/replayHost.test.ts holds the list to the provider's source.

import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { CLAUDE_CODE_REMOTE_DIRECTORY } from '../../src/node/ambientClaude.js';
import { CLAUDE_CODE_MANAGED_DEFAULTS } from '../../src/node/configurationFiles.js';
import { CLAUDE_CODE_USER_DATA_DIRECTORY } from '../../src/node/projectMcpFiles.js';

/** Every absolute host path the provider reads outside a session's home and working directory, as a folder. */
export const REPLAY_HOST_PATHS: readonly string[] = [CLAUDE_CODE_REMOTE_DIRECTORY, CLAUDE_CODE_USER_DATA_DIRECTORY, ...CLAUDE_CODE_MANAGED_DEFAULTS];

/** A folder that is never created: everything under it is absent. */
const ABSENT = join(tmpdir(), `agen-ai-replay-host-${process.pid}-${randomBytes(6).toString('hex')}`);

const named = (value: unknown) => (typeof value === 'string' ? value : value instanceof URL && value.protocol === 'file:' ? fileURLToPath(value) : undefined);
const hosted = (path: string) => REPLAY_HOST_PATHS.some((root) => path === root || path.startsWith(`${root}/`));
/** The path a replay reads instead: the same name under the absent folder. */
const mapped = (value: unknown) => {
  const path = named(value);
  return path !== undefined && hosted(path) ? join(ABSENT, path) : value;
};

const PATH_FIRST = ['access', 'exists', 'lstat', 'open', 'opendir', 'readdir', 'readFile', 'readlink', 'realpath', 'stat', 'statfs', 'createReadStream'];

function remap(target: Record<string, unknown>, name: string): void {
  const original = target[name];
  if (typeof original !== 'function') return;
  const replaced = function (this: unknown, ...args: unknown[]) {
    return Reflect.apply(original as (...args: unknown[]) => unknown, this, [mapped(args[0]), ...args.slice(1)]);
  };
  for (const key of Reflect.ownKeys(original)) {
    if (key === 'length' || key === 'name' || key === 'prototype') continue;
    Object.defineProperty(replaced, key, Object.getOwnPropertyDescriptor(original, key)!);
  }
  target[name] = replaced;
}

for (const name of PATH_FIRST) {
  remap(fs as unknown as Record<string, unknown>, name);
  remap(fs as unknown as Record<string, unknown>, `${name}Sync`);
  remap(fs.promises as unknown as Record<string, unknown>, name);
}
remap(fs.realpathSync as unknown as Record<string, unknown>, 'native');
remap(fs.realpath as unknown as Record<string, unknown>, 'native');
syncBuiltinESMExports();
