// ------------------------------------------------------------------------------------------------
//                steering.ts - Steering Codex's running turn, delivered once the turn records the input - Dependencies: client, turnInput
// ------------------------------------------------------------------------------------------------

import { randomUUID } from 'node:crypto';

import type { AgentError } from '@agen-ai/agent-protocol';
import type { AgentTurnSteeringResult } from '@agen-ai/agent-runtime';

import type { ProviderSteerTurnContext } from '@agen-ai/provider-kit';
import { CodexAppServerRequestError } from '../client.js';
import { createCodexCallWaiters } from '../client/joinedCall.js';
import type { CodexSteerEvidence } from '../client/steeringEvidence.js';
import { codexImageInputUnoffered, codexMethodUnoffered, codexUnsupportedError } from '../client/unoffered.js';
import { codexSteerInputCapability } from '../inputCapability.js';
import { codexRecord, codexString, type CodexJsonValue } from '../protocol.js';
import { mapCodexTurnInput } from '../turnInput.js';
import type { CodexNativeSessionResources, CodexNativeTurnState } from './contracts.js';
import { codexUntilAborted } from './teardown.js';

const steeringError = (code: string, message: string): AgentError =>
  ({ code, message, category: 'unknown', recovery: { kind: 'unknown' } });
const rejected = (code: string, message: string): AgentTurnSteeringResult =>
  ({ status: 'rejected', error: steeringError(code, message) });
const NOT_SENT = rejected('codex_turn_steer_not_sent', 'The steering input was not sent to Codex.');
const UNCERTAIN = rejected('codex_turn_steer_delivery_uncertain',
  'Codex may have received the steering input, but whether the turn recorded it was not observed.');

/** Codex's `turn/steer` answer only admits the input to the turn's pending input, which the turn drops if it ends first. */
function evidenceResult(evidence: CodexSteerEvidence): AgentTurnSteeringResult {
  if (evidence === 'recorded') return { status: 'delivered' };
  if (evidence === 'dropped') {
    return rejected('codex_turn_steer_not_recorded', 'Codex ended the turn without recording the steering input, so nothing was applied.');
  }
  if (evidence === 'unconfirmed') {
    return rejected('codex_turn_steer_unconfirmed', 'Codex did not confirm the steering input before the turn ended.');
  }
  return UNCERTAIN;
}

/**
 * Steering is delivered once the running turn records the input: as a `userMessage` item carrying the client id
 * the provider sent, or, from a Codex that records no client ids, as the turn's next `userMessage` after its own
 * input. Codex refusing it, ending the turn first, or an earlier steer still unconfirmed is a rejection; a
 * receipt naming another turn, or a connection ending after the write, leaves it uncertain. A caller that stops
 * waiting after the write receives `accepted`.
 */
export async function steerCodexTurn(
  materialization: CodexNativeSessionResources,
  state: CodexNativeTurnState,
  input: ProviderSteerTurnContext,
  requestTimeoutMs: number,
): Promise<AgentTurnSteeringResult> {
  if (materialization.threadId !== input.providerConversationId) {
    return rejected('codex_turn_steer_binding_mismatch', 'Codex steering requires the exact provider session binding.');
  }
  const start = state.executionTurnStart;
  let expectedTurnId: string | null = null;
  if (start) {
    try {
      expectedTurnId = await codexUntilAborted(start, input.signal);
    } catch {
      return rejected('codex_turn_steer_active_turn_unavailable', 'Codex did not establish an active turn for steering.');
    }
  }
  if (!expectedTurnId || state.activeTurnId !== expectedTurnId) {
    return rejected('codex_turn_steer_active_turn_unavailable', 'Codex does not have an active turn that accepts steering.');
  }

  const { verification, owner } = materialization.observations;
  if (verification) {
    const signal = input.signal ? AbortSignal.any([owner.stopped, input.signal]) : owner.stopped;
    try {
      await materialization.client.withinRequestTimeout(requestTimeoutMs, signal,
        (deadline) => verification.verify(materialization.client, deadline));
    } catch {
      return NOT_SENT;
    }
  }
  let mappedInput: Awaited<ReturnType<typeof mapCodexTurnInput>> | undefined;
  try {
    materialization.environment.assertCurrent(input.signal);
    mappedInput = await mapCodexTurnInput({
      references: { kind: 'supported', resolve: materialization.environment.resolveReferences },
      content: input,
      capability: codexSteerInputCapability(),
      signal: input.signal,
    });
    await mappedInput.verified.revalidate();
    if (verification) {
      materialization.environment.assertCurrent(input.signal);
      if (state.executionTurnStart !== start || state.activeTurnId !== expectedTurnId || !verification.canSend()) {
        mappedInput.verified.dispose();
        return NOT_SENT;
      }
    }
  } catch (error) {
    mappedInput?.verified.dispose();
    if (error instanceof Error && error.message.startsWith('codex_environment_selection_')) {
      return rejected(error.message, 'The referenced content is not what the Codex environment currently selects.');
    }
    return rejected('codex_turn_steer_input_unsupported', 'Codex steering does not accept this input.');
  }
  const clientUserMessageId = `agenai-steer-${randomUUID()}`;
  // Watched before the write: Codex may record the input before it answers.
  const watch = materialization.client.watchSteer({
    threadId: materialization.threadId, turnId: expectedTurnId, clientId: clientUserMessageId,
  });
  if (!watch) {
    mappedInput.verified.dispose();
    return rejected('codex_turn_steer_pending', 'Codex has not confirmed an earlier steering input of this turn, so this one was not sent.');
  }
  let written = false;
  let refused = false;
  let receiptDeferred = false;
  const accepted: AgentTurnSteeringResult = { status: 'accepted' };
  const provisional = () => {
    const disposition = watch.disposition();
    return disposition === undefined ? accepted : evidenceResult(disposition);
  };
  const matchesTurn = (value: CodexJsonValue) => codexString(codexRecord(value).turnId) === expectedTurnId;
  // The caller can stop waiting while Codex still owns the input: its abort ends only its own wait, and the sent write's
  // result is then `accepted`. In append-order mode the watch must keep its place until that input is recorded or the
  // native turn ends.
  const observed = () => codexUntilAborted(watch.evidence.then(evidenceResult, () => UNCERTAIN), input.signal, () => accepted);
  const waiters = createCodexCallWaiters('steer');
  const leave = waiters.join(input.signal);
  try {
    const receipt = materialization.client.steerTurn({
      threadId: materialization.threadId,
      input: mappedInput.input,
      expectedTurnId,
      clientUserMessageId,
      waiters,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
      onAdmitted: () => {
        written = true;
      },
      onReceiptDeferred: () => { receiptDeferred = true; },
      onDeferredReceipt: (receipt) => {
        if (!matchesTurn(receipt)) {
          verification?.invalidate();
          materialization.client.reportDeferredControl('codex_turn_steer_receipt_mismatch');
        }
      },
      onDeferredRefusal: watch.dispose,
      onDeferredLoss: () => verification?.invalidate(),
    });
    // A caller's departure ends only its wait. The receipt can still invalidate this approval.
    if (verification) void receipt.then((result) => {
      if (!receiptDeferred && !matchesTurn(result)) verification.invalidate();
    }, (error: unknown) => {
      if (written && !(error instanceof CodexAppServerRequestError)) verification.invalidate();
    });
    const result = await codexUntilAborted(receipt, input.signal);
    if (receiptDeferred) return provisional();
    // A newer Codex may add receipt fields; only the accepted turn id names the turn that holds the input.
    if (!matchesTurn(result)) {
      return rejected('codex_turn_steer_receipt_mismatch', 'Codex returned an invalid steering receipt for the active turn.');
    }
    const outcome = await materialization.client.untilOutputBackpressure(observed(), accepted);
    return outcome.status === 'accepted' ? provisional() : outcome;
  } catch (error) {
    refused = error instanceof CodexAppServerRequestError;
    if (codexMethodUnoffered(error, 'turn/steer')) {
      return { status: 'rejected', error: codexUnsupportedError('codex_turn_steer_unsupported', 'The running Codex does not offer turn/steer.') };
    }
    if (codexImageInputUnoffered(error)) {
      return { status: 'rejected', error: codexUnsupportedError('codex_image_input_unsupported', 'The running Codex does not accept image input.') };
    }
    if (error instanceof CodexAppServerRequestError) {
      return rejected('codex_turn_steer_rejected', 'Codex rejected steering for the expected active turn.');
    }
    if (!written) return NOT_SENT;
    // The receipt was lost: the turn's own record still settles it, unless the connection or the caller ends first.
    return await observed();
  } finally {
    leave();
    if (!written || refused) watch.dispose();
    mappedInput.verified.dispose();
  }
}
