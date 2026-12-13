// ------------------------------------------------------------------------------------------------
//                turnTeardown.ts - One dispatch and settlement owner for native prompt teardown
// ------------------------------------------------------------------------------------------------

import type { AcpClient } from '@agen-ai/acp-transport';
import { createAcpStandardSessionOperations } from '@agen-ai/acp-transport/client';
import type { AgentProviderTurnInterruptionResult } from '@agen-ai/agent-runtime';
import { ProviderTurnUncertaintyError, providerTurnCleanupError } from '@agen-ai/provider-kit';
import type { GrokBuildSessionMaterializationRuntime } from './sessionContracts.js';
import type { GrokBuildRetainedTurnContext } from './turnContext.js';

export async function cancelGrokBuildPrompt(input: {
  readonly client: AcpClient;
  readonly sessionId: string;
  readonly afterDispatch: () => void | Promise<void>;
  readonly cancelActiveOperations: () => Promise<void>;
}): Promise<void> {
  try {
    await createAcpStandardSessionOperations(input.client).cancel({
      sessionId: input.sessionId, _meta: { cancelTrigger: 'ctrl_c' },
    });
  } finally {
    await input.afterDispatch();
    await input.cancelActiveOperations();
  }
}

export function teardownGrokBuildTurn(input: {
  readonly retained: GrokBuildRetainedTurnContext;
  readonly runtime: GrokBuildSessionMaterializationRuntime;
  readonly reason: unknown;
  readonly cancelGraceMs: number;
  readonly prepared?: Promise<void>;
}): Promise<AgentProviderTurnInterruptionResult> {
  const { retained } = input;
  if (retained.cancellationAttempt) return retained.cancellationAttempt;
  const abort = () => retained.cancelController.abort(input.reason);
  const attempt = Promise.resolve().then(async (): Promise<AgentProviderTurnInterruptionResult> => {
    const lease = retained.runtimeAccess;
    if (!retained.promptSubmitted) {
      abort();
      await input.prepared;
      return { status: 'canceled' };
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<null>((resolve) => { timer = setTimeout(resolve, input.cancelGraceMs, null); });
    const settlement = await (async () => {
      // A premature reader abort can race close(). Every entered path claims this same dispatch
      // before it can release or stop the lease.
      if (!retained.promptResponseObserved) {
        await Promise.race([deadline, cancelGrokBuildPrompt({ client: lease.client,
          sessionId: retained.mappingContext.providerThreadId, afterDispatch: abort,
          cancelActiveOperations: lease.cancelActiveOperations,
        }).catch(() => undefined)]);
      }
      abort();
      return Promise.race([retained.promptSettlement, deadline]);
    })().finally(() => clearTimeout(timer));
    if (settlement && settlement.kind !== 'failed') {
      const response = settlement.kind === 'completed' ? settlement.response : undefined;
      return { status: response !== null && typeof response === 'object' && !Array.isArray(response)
        && response.stopReason === 'cancelled' ? 'canceled' : 'accepted' };
    }
    void lease.reportFailure('grok_build_turn_cancel_timeout');
    let error: Error = new ProviderTurnUncertaintyError();
    try { await input.runtime.stop(); }
    catch (cleanupError) { error = providerTurnCleanupError(error, cleanupError); }
    try { retained.queue.push({ kind: 'session_failed', error }); } catch { /* An ending reader already owns the error. */ }
    return { status: 'accepted' };
  });
  retained.cancellationAttempt = attempt;
  return attempt;
}
