import type { AgentTurnInteractionMode } from '@agen-ai/agent-protocol';
import { type AgentProviderTurnInterruptionResult, type AgentTurnSteeringResult } from '@agen-ai/agent-runtime';

import type { ProviderInterruptTurnContext, ProviderSteerTurnContext } from '@agen-ai/provider-kit';
import { codexRecord, codexString } from '../protocol.js';
import type { CodexNativeSessionResources, CodexNativeTurnState, CodexTurnRequests } from './contracts.js';
import { steerCodexTurn } from './steering.js';
import { CODEX_INTERRUPT_RETRY_MS, codexPause, codexUntilAborted, createCodexTurnTeardown } from './teardown.js';

export function createCodexTurnControl(options: {
  readonly materialization: CodexNativeSessionResources;
  readonly requests: Pick<CodexTurnRequests, 'resetItemTracking'>;
  readonly now: () => Date;
  readonly requestTimeoutMs: number;
}) {
  const materialization = options.materialization;
  const { verification } = materialization.observations;
  const terminalReceived = (turnId: string) => materialization.client.nativeTurnEnded(turnId);
  /** The native turn this session owns, from Codex's `turn/start` receipt until Codex's `turn/completed` arrives, read or not. */
  let activeTurnId: string | null = null;
  const currentTurnId = () => {
    if (activeTurnId !== null && terminalReceived(activeTurnId)) activeTurnId = null;
    return activeTurnId;
  };
  /** A `turn/start` awaiting its receipt, owned until the receipt arrives even if its turn's reader has left. */
  let inFlightTurnStart: Promise<string | null> | null = null;
  /** The running execution's own `turn/start`, from its write until the execution ends. */
  let executionTurnStart: Promise<string | null> | null = null;
  let activeInteractionMode: AgentTurnInteractionMode | null = null;
  /** Codex answered a `turn/start` without naming the turn it started: one may run that nothing can see end. */
  let unnamedTurn = false;

  const state: CodexNativeTurnState = Object.freeze<CodexNativeTurnState>({
    get activeTurnId() { return currentTurnId(); },
    get inFlightTurnStart() { return inFlightTurnStart; },
    get executionTurnStart() { return executionTurnStart; },
    get activeInteractionMode() { return activeInteractionMode; },
    beginExecution(interactionMode) {
      activeInteractionMode = interactionMode;
      executionTurnStart = null;
      options.requests.resetItemTracking();
    },
    trackStart(operation) {
      const turnStart = operation.then((turnResult) => {
        const providerTurnId = codexString(codexRecord(codexRecord(turnResult).turn).id) ?? null;
        if (!providerTurnId) {
          throw new Error('Codex app-server turn start response is missing a turn id.');
        }
        activeTurnId = providerTurnId;
        return providerTurnId;
      });
      inFlightTurnStart = turnStart;
      executionTurnStart = turnStart;
      const settle = () => {
        if (inFlightTurnStart === turnStart) inFlightTurnStart = null;
      };
      turnStart.then(settle, () => {
        settle();
        if (executionTurnStart === turnStart) executionTurnStart = null;
      });
      return turnStart;
    },
    adoptStartedTurn(providerTurnId) {
      if (providerTurnId === null) unnamedTurn = true;
      else if (!terminalReceived(providerTurnId)) activeTurnId = providerTurnId;
    },
    completeNativeTurn(providerTurnId) {
      if (verification && !terminalReceived(providerTurnId)) verification.invalidate();
      if (activeTurnId === providerTurnId) activeTurnId = null;
    },
    async previousTurnEnd(signal) {
      const start = inFlightTurnStart;
      const active = currentTurnId();
      if (active === null && start === null) return;
      materialization.client.turnWaitingForPrevious();
      const turnId = active ?? await codexUntilAborted(start!.catch(() => null), signal);
      if (turnId === null) return;
      await materialization.client.nativeTurnEnd(turnId, signal);
      // A disconnected client also releases waiters. Only the matching terminal settles verified work.
      if (verification && !terminalReceived(turnId)) verification.invalidate();
      if (activeTurnId === turnId) activeTurnId = null;
    },
    finishExecution() {
      activeInteractionMode = null;
      executionTurnStart = null;
    },
  });
  const teardown = createCodexTurnTeardown({ materialization, state });

  return Object.freeze({
    state,
    abandonTurn: teardown.abandon,
    async interruptTurn(
      input: ProviderInterruptTurnContext,
      invalidateMaterialization: () => Promise<void>,
      cancelPreparation: () => void,
    ): Promise<AgentProviderTurnInterruptionResult> {
      if (materialization.threadId !== input.providerConversationId) {
        return {
          status: 'failed',
          error: {
            code: 'codex_turn_interrupt_binding_mismatch',
            message: 'Codex provider session binding changed before interruption.',
            category: 'unknown',
            recovery: { kind: 'unknown' },
          },
        };
      }
      return teardown.teardown({
        cancelPreparation,
        invalidateMaterialization,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      });
    },
    steerTurn(input: ProviderSteerTurnContext): Promise<AgentTurnSteeringResult> {
      return steerCodexTurn(materialization, state, input, options.requestTimeoutMs);
    },
    /**
     * A close's running turn, inside the close's seal: Codex's interrupt, then Codex's end of it, within `signal`; whether
     * none still runs. A turn Codex started without naming it cannot be seen to end, so it never counts as ended.
     */
    async endForClose(signal: AbortSignal): Promise<boolean> {
      const start = inFlightTurnStart ?? executionTurnStart;
      const turnId = currentTurnId() ?? (start ? await codexUntilAborted(start.catch(() => null), signal) : null) ?? currentTurnId();
      if (turnId === null) return !unnamedTurn;
      if (terminalReceived(turnId)) return true;
      // Codex's `turn/completed` ends the turn whether or not its answer to the interrupt ever comes.
      const ending = materialization.client.nativeTurnEnd(turnId, signal);
      ending.catch(() => undefined);
      const ended = ending.then(() => !verification || terminalReceived(turnId), () => false);
      // A failed interrupt is retried, never taken as settlement, until Codex ends the turn or its process ends.
      // An interrupt already dispatched for the turn is joined: this close waits on its settlement with its own signal.
      for (;;) {
        const interrupted = await codexUntilAborted(Promise.race([ended, teardown.interruptForClose(turnId, signal)]), signal);
        if (typeof interrupted === 'boolean') return interrupted;
        if (interrupted.status !== 'failed') return codexUntilAborted(ended, signal);
        if (await codexUntilAborted(Promise.race([ended, codexPause(CODEX_INTERRUPT_RETRY_MS).then(() => null)]), signal) !== null) return ended;
      }
    },
    retire() {
      // Replacement can retire a connection after the output reader left. An interrupt receipt
      // alone cannot authorize more work on its successor.
      if (verification && (unnamedTurn || inFlightTurnStart !== null || currentTurnId() !== null)) verification.invalidate();
      activeInteractionMode = null;
      activeTurnId = null;
      unnamedTurn = false;
      inFlightTurnStart = null;
      executionTurnStart = null;
      teardown.retire();
    },
  });
}
