// ------------------------------------------------------------------------------------------------
//                signOut.ts - Preserve the original account across uncertain native sign-out
// ------------------------------------------------------------------------------------------------

import type { AgentProviderOperationResult } from '@agen-ai/agent-runtime';
import { createAbortScope } from '@agen-ai/provider-kit';
import { grokBuildAuthenticationError } from './loginFlow.js';
import type { GrokBuildAccountOwnership } from './ownership.js';
import { GROK_BUILD_AUTHENTICATION_PROBE_MS, type GrokBuildAccount } from './state.js';

export function createGrokBuildSignOut(claim: GrokBuildAccountOwnership, ownerSignal: AbortSignal, cleanup: () => Promise<void>) {
  let target: Extract<GrokBuildAccount, { status: 'signed_in' }> | undefined;
  let pending: Promise<AgentProviderOperationResult> | undefined;
  const failed = (code: string, message: string) => ({ status: 'failed', error: grokBuildAuthenticationError(code, message) } as const);

  async function dispatch(signal?: AbortSignal): Promise<AgentProviderOperationResult> {
    await cleanup();
    const scope = createAbortScope({ ownerSignal, callerSignal: signal,
      deadline: new Date(Date.now() + GROK_BUILD_AUTHENTICATION_PROBE_MS) });
    try {
      const observed = await claim.read(scope.signal);
      if (observed.status === 'signed_out') return { status: 'completed' };
      if (target !== undefined) {
        if (observed.status !== 'signed_in' || !observed.identity || !target.identity) return { status: 'accepted' };
        if (claim.compare(target, observed) !== 'unchanged') {
          return failed('grok_build_logout_account_changed', 'The native Grok account changed during sign-out.');
        }
      } else if (observed.status !== 'signed_in') {
        return failed('grok_build_logout_account_unknown', 'Grok Build could not identify its active sign-in.');
      }
      let command;
      try {
        command = claim.logout(scope.signal);
      } catch {
        return failed('grok_build_logout_failed', 'Grok Build could not start sign-out.');
      }
      target = observed;
      const result = await command.finished;
      if (!result.stopped && result.exit?.code === 0) return { status: 'completed' };
      if (!command.started) return failed('grok_build_logout_failed', 'Grok Build could not start sign-out.');
      return { status: 'accepted' };
    } finally {
      scope.dispose();
    }
  }

  return Object.freeze({
    run(signal?: AbortSignal) {
      pending ??= dispatch(signal).finally(() => { pending = undefined; });
      return pending;
    },
    joining: () => pending,
  });
}
