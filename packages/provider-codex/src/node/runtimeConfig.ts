// ------------------------------------------------------------------------------------------------
//                runtimeConfig.ts - Codex readiness over the instance's probe process
// ------------------------------------------------------------------------------------------------

import type { AgentProviderReadiness } from '@agen-ai/agent-runtime';

import { checkCodexAppServerProcessReadiness, type CodexAppServerProcessReadinessOptions } from './processReadiness.js';

const CODEX_LIVE_READINESS_CACHE_TTL_MS = 30_000;

export interface CodexLiveReadinessCheck {
  readonly check: () => Promise<AgentProviderReadiness>;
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
    check() {
      const nowMs = input.now().getTime();
      if (cached && cached.expiresAtMs > nowMs) return cached.readiness;
      const readiness = checkCodexAppServerProcessReadiness(input.probeOptions());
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
