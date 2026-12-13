// ------------------------------------------------------------------------------------------------
//                runtime.ts - SDK-owned environment generations
// ------------------------------------------------------------------------------------------------

import type { AgentInstanceId } from '@agen-ai/agent-protocol';
import { createProviderEnvironmentSource, createProviderEnvironmentSources, type ProviderEnvironmentSourceLease } from '@agen-ai/provider-kit/node';
import type { GrokBuildProviderOptions } from '../../options.js';

export interface GrokBuildEnvironmentRuntime {
  readonly refresh: (signal?: AbortSignal) => Promise<ProviderEnvironmentSourceLease>;
  readonly revalidate: (lease: ProviderEnvironmentSourceLease, signal?: AbortSignal) => Promise<void>;
  readonly invalidate: () => void;
  readonly dispose: () => void;
}

export function createGrokBuildEnvironmentRuntime(instanceId: AgentInstanceId, readAuthority?: GrokBuildProviderOptions['environmentAuthority']): GrokBuildEnvironmentRuntime {
  let authority: string | null = 'application';
  let issued = 0;
  let applied = 0;
  const source = createProviderEnvironmentSource({
    environmentSources: createProviderEnvironmentSources(),
    instanceId,
    readAuthority: () => authority,
  });

  async function refresh(signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (readAuthority) {
      const sequence = ++issued;
      const observed = await readAuthority();
      signal?.throwIfAborted();
      if (sequence > applied) {
        applied = sequence;
        authority = observed;
      }
    }
    if (authority === null) {
      source.invalidate();
      throw new Error('grok_build_environment_source_unavailable');
    }
    return source.refresh();
  }

  return {
    refresh,
    async revalidate(lease, signal) {
      if (await refresh(signal) !== lease) throw new Error('grok_build_environment_source_changed');
    },
    invalidate: source.invalidate,
    dispose: source.dispose,
  };
}
