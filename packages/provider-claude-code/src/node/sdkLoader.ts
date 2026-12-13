// ------------------------------------------------------------------------------------------------
//                sdkLoader.ts - Lazy Claude Agent SDK loading and run-time version detection (B2, D20)
// ------------------------------------------------------------------------------------------------

import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

import type { ClaudeAgentSdkModule as PublicSdkModule } from './publicTypes.js';
import type { ClaudeAgentSdkModule } from './sdk/contracts.js';

export interface ClaudeCodeSdkLoader {
  readonly load: () => Promise<ClaudeAgentSdkModule>;
  /** The installed SDK's version, read from its package; undefined when it is not installed. */
  readonly version: () => Promise<string | undefined>;
  /** Path of the SDK's entry, used to locate the binary it bundles. */
  readonly entry: () => string | undefined;
}

const SDK = '@anthropic-ai/claude-agent-sdk';

export function createClaudeCodeSdkLoader(publicLoader?: () => Promise<PublicSdkModule>): ClaudeCodeSdkLoader {
  const custom = publicLoader as (() => Promise<ClaudeAgentSdkModule>) | undefined;
  const require = createRequire(import.meta.url);
  let loaded: Promise<ClaudeAgentSdkModule> | undefined;
  const entry = () => {
    if (custom) return undefined;
    try { return require.resolve(SDK); } catch { return undefined; }
  };
  const load = () => {
    loaded ??= (custom ? custom() : import('@anthropic-ai/claude-agent-sdk') as Promise<ClaudeAgentSdkModule>);
    loaded.catch(() => { loaded = undefined; });
    return loaded;
  };
  return Object.freeze({
    load,
    async version() {
      if (custom) {
        try {
          const version = (await load() as { readonly version?: unknown }).version;
          return typeof version === 'string' ? version : undefined;
        } catch {
          return undefined;
        }
      }
      const path = entry();
      if (!path) return undefined;
      try {
        const manifest = JSON.parse(await readFile(join(dirname(path), 'package.json'), 'utf8')) as { version?: unknown };
        return typeof manifest.version === 'string' ? manifest.version : undefined;
      } catch {
        return undefined;
      }
    },
    entry,
  });
}
