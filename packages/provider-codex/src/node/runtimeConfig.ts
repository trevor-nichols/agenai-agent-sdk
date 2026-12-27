// ------------------------------------------------------------------------------------------------
//                runtimeConfig.ts - Codex readiness over the instance's probe process
// ------------------------------------------------------------------------------------------------

import type { AgentProviderReadiness } from '@agen-ai/agent-runtime';

import { checkCodexAppServerProcessReadiness, codexReadinessAuthorityFailure, type CodexAppServerProcessReadinessOptions } from './processReadiness.js';

const CODEX_LIVE_READINESS_CACHE_TTL_MS = 30_000;

export interface CodexLiveReadinessCheck {
  readonly check: (signal?: AbortSignal) => Promise<AgentProviderReadiness>;
  /** A login or sign-out changed what Codex reports; the next check probes again. */
  readonly invalidate: () => void;
}

/** One probe answers every check for 30 seconds of the injected clock; a probe that throws is not kept. */
export function createCodexLiveReadinessCheck(input: Readonly<{
  probeOptions: () => CodexAppServerProcessReadinessOptions;
  now: () => Date;
}>): CodexLiveReadinessCheck {
  let cached: { readonly expiresAtMs: number; readonly readiness: Promise<AgentProviderReadiness> } | undefined;

  return Object.freeze({
    check(signal?: AbortSignal) {
      // A caller with cancellation owns its verified key handoff. It cannot abandon a shared login
      // or cancel another caller's process. Ordinary readiness keeps its shared probe.
      const options = input.probeOptions();
      if (signal && options.apiKey && options.verifyAuthority) return checkCodexAppServerProcessReadiness(options, signal);
      const nowMs = input.now().getTime();
      if (cached && cached.expiresAtMs > nowMs) {
        if (!options.verifyAuthority) return cached.readiness;
        return cached.readiness.then((result) => result.status === 'ready'
          ? codexReadinessAuthorityFailure(options) ?? result : result);
      }
      const readiness = checkCodexAppServerProcessReadiness(options);
      const entry = { expiresAtMs: nowMs + CODEX_LIVE_READINESS_CACHE_TTL_MS, readiness };
      cached = entry;
      readiness.catch(() => {
        if (cached === entry) cached = undefined;
      });
      return readiness;
    },
    invalidate() {
      cached = undefined;
    },
  });
}
