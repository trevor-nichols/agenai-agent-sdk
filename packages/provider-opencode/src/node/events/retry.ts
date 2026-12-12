// ------------------------------------------------------------------------------------------------
//                retry.ts - OpenCode's scheduled model-call retry as the turn's runtime.retrying event
// ------------------------------------------------------------------------------------------------

import type { AgentFailureCategory } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

import type { OpenCodeEvent } from './stream.js';
import { nativeRecord, openCodeOutput, openCodeProviderRefs, type OpenCodeTurnContext } from './types.js';

/** The status OpenCode's model call got; any other or none is the provider's or unknown, never a narrower cause. */
function category(status: unknown): AgentFailureCategory {
  if (status === 429) return 'rate_limited';
  if (status === 503 || status === 529) return 'overloaded';
  return typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 599 ? 'provider' : 'unknown';
}

/**
 * `session.retry.scheduled`: OpenCode retries the model call itself, at `at`. The message is fixed and OpenCode's own
 * error text stays in its log, as for a failed turn; the status, attempt and delay are OpenCode's.
 */
export function mapOpenCodeRetry(context: OpenCodeTurnContext, occurredAt: string, event: OpenCodeEvent): AgentProviderOutput {
  const error = nativeRecord(event.data.error);
  const status = error?.status;
  const attempt = event.data.attempt;
  const delayMs = typeof event.data.at === 'number' && Number.isFinite(event.data.at)
    ? Math.max(0, Math.round(event.data.at - Date.parse(occurredAt))) : undefined;
  return openCodeOutput(context, occurredAt, {
    type: 'runtime.retrying',
    providerRefs: openCodeProviderRefs(context),
    payload: {
      owner: 'provider',
      error: {
        category: category(status), code: 'opencode_model_call_retrying', message: 'OpenCode is retrying the model call.',
        recovery: { kind: 'none' },
        context: { component: 'provider-opencode', operation: 'opencode.turn', ...(typeof status === 'number' && Number.isInteger(status) ? { status: String(status) } : {}) },
      },
      ...(typeof attempt === 'number' && Number.isSafeInteger(attempt) && attempt > 0 ? { attempt } : {}),
      ...(delayMs !== undefined && Number.isSafeInteger(delayMs) ? { delayMs } : {}),
    },
  }, event);
}
