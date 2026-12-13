// ------------------------------------------------------------------------------------------------
//                turnSettlement.ts - How one OpenCode turn ends: its summary, its last outputs, its undelivered prompt - Dependencies: turnPublication
// ------------------------------------------------------------------------------------------------

import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

import type { ProviderRunTurnContext } from '@agen-ai/provider-kit';
import { createProviderRefs } from '@agen-ai/provider-kit/node';

import type { OpenCodeDisplay } from './displayText.js';
import { openCodePlanArtifactOutputs } from './events/plan.js';
import { openCodeOutput, openCodeProviderRefs, type OpenCodeTurnContext, type OpenCodeTurnState } from './events/types.js';
import type { OpenCodeFittedText } from './fittedText.js';
import type { OpenCodeWriteOwner } from './joinedCalls.js';
import type { OpenCodeMaterialization } from './materializationRuntime.js';
import { openCodeApplicationText } from './raw.js';
import { openCodeTurnFailure } from './turnErrors.js';
import type { OpenCodeTurnPublication } from './turnPublication.js';

export function openCodeInputSummary(command: ProviderRunTurnContext, display: OpenCodeDisplay): OpenCodeFittedText | string {
  return display.applicationText(openCodeApplicationText(command.summary ?? command.parts.filter((part) => part.type === 'text').map((part) => part.text)
    .join('\n')), 2_000) ?? '';
}

/** An encrypted key's candidate passphrases are still being tried: its decrypted forms may not be replaced in this turn's output yet. */
export const OPENCODE_KEYS_PENDING = Object.freeze({ code: 'opencode_credential_keys_pending',
  message: 'An encrypted key is still being opened with its candidate passphrases, so its decrypted forms may not be replaced in this turn\'s output yet.' });

export function openCodeTurnMapping(context: OpenCodeTurnContext, state: OpenCodeTurnState, materialization: OpenCodeMaterialization | undefined,
  occurredAt: string) {
  return { context, state, occurredAt, workspace: materialization?.workspace ?? '', mcpServers: materialization?.mcpServers() ?? [] };
}

/** The turn's end: every item still open ends first, then its plan, usage and outcome. */
export function* settleOpenCodeTurn(input: {
  readonly publication: OpenCodeTurnPublication;
  readonly context: OpenCodeTurnContext;
  readonly state: OpenCodeTurnState;
  readonly materialization: OpenCodeMaterialization | undefined;
  readonly occurredAt: string;
  readonly outcome: 'completed' | 'failed' | 'canceled';
  readonly connectionClosed?: boolean;
  readonly reasonCode?: string;
  readonly reason?: string;
  /** The turn's prompt message id in OpenCode, which a fork through this turn copies history after. */
  readonly historyAnchor?: string | undefined;
}): Iterable<AgentProviderOutput> {
  if (input.state.terminal) return;
  // Only an open connection can carry an unfinished child's text into a later turn.
  if (!input.connectionClosed) input.state.terminal = input.outcome;
  const remaining = input.publication.teardown(openCodeTurnMapping(input.context, input.state, input.materialization, input.occurredAt), input.outcome,
    () => input.materialization?.usage.take());
  input.state.terminal = input.outcome;
  yield* remaining;
  const outputs: AgentProviderOutput[] = input.outcome === 'completed' ? [...openCodePlanArtifactOutputs(input)] : [];
  const refs = input.historyAnchor === undefined ? openCodeProviderRefs(input.context)
    : createProviderRefs({ conversationId: input.context.nativeSessionId, turnId: input.context.turnId, historyAnchor: input.historyAnchor })!;
  const error = input.outcome === 'failed' ? openCodeTurnFailure(input.reasonCode ?? 'opencode_execution_failed') : undefined;
  if (error) outputs.push(openCodeOutput(input.context, input.occurredAt, { type: 'runtime.error', providerRefs: refs, payload: { error } }));
  outputs.push(openCodeOutput(input.context, input.occurredAt, { type: 'turn.completed', providerRefs: refs,
    payload: { outcome: input.outcome, structuredOutput: { kind: 'not_requested' }, ...(error ? { error } : {}), ...(input.reason ? { reason: input.reason } : {}) } }));
  yield* input.publication.publish(outputs);
}

/**
 * OpenCode keeps a prompt it never delivered in its inbox and runs it with the next one; the turn deletes its own
 * entry (OpenCode cancels an undelivered item and ignores one already gone). Prompts others queued stay.
 */
export async function removeUndeliveredOpenCodePrompt(materialization: OpenCodeMaterialization, context: OpenCodeTurnContext, inbox: string,
  occurredAt: string, owner: OpenCodeWriteOwner): Promise<readonly AgentProviderOutput[]> {
  try {
    await materialization.inbox.cancel(inbox, owner);
    return [];
  } catch {
    return [openCodeOutput(context, occurredAt, { type: 'runtime.warning', providerRefs: openCodeProviderRefs(context), payload: {
      code: 'opencode_inbox_cleanup_failed', message: 'OpenCode may still run this turn\'s prompt with the next one.' } })];
  }
}
