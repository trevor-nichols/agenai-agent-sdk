// ------------------------------------------------------------------------------------------------
//                steering.ts - Whether OpenCode delivered a steer into the execution it was meant for (D49) - Dependencies: agent-runtime
// ------------------------------------------------------------------------------------------------

import type { AgentTurnSteeringResult } from '@agen-ai/agent-runtime';

import { submitOpenCodePrompt } from './promptSubmission.js';
import type { OpenCodeWriteCallers } from './joinedCalls.js';
import type { OpenCodeExecutionState, OpenCodeIngressLedger } from './ingressLedger.js';
import type { OpenCodeMaterialization } from './materializationRuntime.js';
import { openCodeControlIngressSignal, openCodeCurrentEpoch, type OpenCodeInboxObligations, type OpenCodeInterruptTarget } from './teardown.js';
import type { OpenCodePrompt } from './turnInput.js';

/** How long a steer waits for OpenCode to deliver it; then the provider withdraws it, as when its execution ends first. */
export const OPENCODE_STEER_DELIVERY_MS = 30_000;
/** After OpenCode answered a withdrawal, how long its own word on whether it cancelled or had delivered the entry is awaited. */
const WITHDRAWAL_EVIDENCE_MS = 2_000;

/**
 * - `delivered`: OpenCode delivered the entry into the target execution.
 * - `withdrawn`: OpenCode cancelled it (the provider's withdrawal, or another client's cancel) undelivered: nothing was applied.
 * - `elsewhere`: OpenCode delivered it into another execution of the session.
 * - `unconfirmed`: no evidence either way (the stream failed, the connection was released, the wait was aborted, or the
 *   withdrawal went unanswered); the entry stays with teardown.
 */
export type OpenCodeSteerOutcome = 'delivered' | 'withdrawn' | 'elsewhere' | 'unconfirmed';

/** The execution a steer must reach: its epoch once OpenCode started it, and whether OpenCode ended it. */
export type OpenCodeSteerTarget = Readonly<{ epoch?: number; ended: boolean }>;

/**
 * The inbox owns the receipt so close can withdraw its entry independently of other admissions. `admit` gates the
 * write at dispatch, against both the session's close and the target execution's end. Once sent, its receipt is read
 * whatever the caller does.
 */
export function submitOpenCodeSteer(input: Readonly<{ materialization: OpenCodeMaterialization;
  sessionId: string; prompt: OpenCodePrompt; admit: () => void; callers: OpenCodeWriteCallers }>) {
  const { materialization, sessionId } = input;
  return submitOpenCodePrompt({ client: materialization.client, ingress: materialization.router.ingress, inbox: materialization.inbox,
    nativeSessionId: sessionId, owned: materialization.owned, purpose: 'steer', admit: input.admit,
    body: { ...input.prompt.body, delivery: 'steer' }, owner: input.callers });
}

const ended = (state: OpenCodeExecutionState, epoch: number) => state.epoch > epoch || (state.epoch === epoch && !state.running);

/**
 * A turn's execution is the one that delivered its prompt (`promptInbox`, its own entry; else the session's latest).
 * OpenCode delivers inbox entries in the order it accepted them, so a steer sent after the prompt can reach that
 * execution or a later one, never an earlier one.
 */
export function openCodeTurnTarget(ingress: OpenCodeIngressLedger, sessionId: string, promptInbox?: string): OpenCodeSteerTarget {
  const prompt = promptInbox === undefined ? ingress.latest(sessionId, 'prompt') : ingress.entry(promptInbox);
  if (!prompt || prompt.state.kind === 'cancelled' || (prompt.state.kind === 'pending' && prompt.released)) return { ended: true };
  if (prompt.state.kind === 'pending') return { ended: false };
  return { epoch: prompt.state.epoch, ended: ended(ingress.execution(sessionId), prompt.state.epoch) };
}

/**
 * OpenCode is asked to stop a turn's execution, the one its own prompt was delivered into, by the epoch the ingress
 * ledger recorded as it arrived. `admit`, an application's stop, is checked as the interrupt is sent.
 */
export function interruptOpenCodeTurn(active: { interrupted: boolean; readonly promptInbox?: string;
  readonly materialization: Pick<OpenCodeMaterialization, 'router' | 'interrupt'> }, sessionId: string,
  options?: Pick<OpenCodeInterruptTarget, 'signal' | 'admit' | 'owner' | 'cleanup'>) {
  active.interrupted = true;
  const { ingress } = active.materialization.router;
  const state = ingress.execution(sessionId);
  const epoch = openCodeTurnTarget(ingress, sessionId, active.promptInbox).epoch ?? (state.running ? state.epoch : state.epoch + 1);
  return active.materialization.interrupt({ sessionId, epoch, ...options, ...(options?.signal ? { application: true } : {}) });
}

/**
 * A subagent's execution running when it was steered, or its first one when OpenCode created it and has not started it yet;
 * undefined once the subagent ran and stopped, since OpenCode would start an execution of its own for the steer.
 */
export function openCodeSubagentTarget(ingress: OpenCodeIngressLedger, sessionId: string): (() => OpenCodeSteerTarget) | undefined {
  const state = ingress.execution(sessionId);
  const epoch = openCodeCurrentEpoch(state);
  return ended(state, epoch) ? undefined : () => ({ epoch, ended: ended(ingress.execution(sessionId), epoch) });
}

/**
 * Settles on OpenCode's own evidence for this entry: its delivery (into the target or another execution) or its cancel.
 * When the target execution ends first, or `OPENCODE_STEER_DELIVERY_MS` passes, the entry is withdrawn from its owning
 * session's inbox so it never becomes work nobody owns. Paused ingress leaves the entry with teardown and its
 * delivery evidence continues to be recorded by the ingress ledger when reads resume.
 */
export async function awaitOpenCodeSteer(input: {
  readonly ingress: OpenCodeIngressLedger;
  readonly inbox: OpenCodeInboxObligations;
  readonly inboxId: string;
  readonly target: () => OpenCodeSteerTarget;
  readonly callers: OpenCodeWriteCallers;
  readonly signal?: AbortSignal;
}): Promise<OpenCodeSteerOutcome> {
  const { ingress } = input;
  const controlSignal = () => openCodeControlIngressSignal(input.inbox.backpressure(), input.signal);
  const settled = (): OpenCodeSteerOutcome | undefined => {
    const state = ingress.entry(input.inboxId)?.state;
    if (state?.kind === 'delivered') return state.epoch === input.target().epoch ? 'delivered' : 'elsewhere';
    if (state?.kind === 'cancelled') return 'withdrawn';
    return ingress.isBlind() || controlSignal().aborted ? 'unconfirmed' : undefined;
  };
  function wait(milliseconds: number): Promise<void> {
    const signal = controlSignal();
    return signal.aborted ? Promise.resolve() : ingress.changed(milliseconds, signal);
  }
  const deadline = Date.now() + OPENCODE_STEER_DELIVERY_MS;
  for (let outcome = settled(); !outcome; outcome = settled()) {
    if (input.target().ended || Date.now() >= deadline) {
      try {
        await input.inbox.cancel(input.inboxId, input.callers);
      } catch {
        return 'unconfirmed';
      }
      const evidence = Date.now() + WITHDRAWAL_EVIDENCE_MS;
      for (let withdrawn = settled(); ; withdrawn = settled()) {
        if (withdrawn) return withdrawn;
        if (Date.now() >= evidence) return 'unconfirmed';
        await wait(evidence - Date.now());
      }
    }
    await wait(deadline - Date.now());
  }
  return settled()!;
}

export const OPENCODE_STEER_INACTIVE = Object.freeze({ code: 'opencode_steer_turn_inactive', message: 'The turn is not running.',
  category: 'unknown', recovery: { kind: 'none' } } as const);

export function openCodeSteeringResult(outcome: OpenCodeSteerOutcome): AgentTurnSteeringResult {
  if (outcome === 'delivered') return { status: 'delivered' };
  if (outcome === 'withdrawn') {
    return { status: 'rejected', error: { code: 'opencode_steer_not_consumed', category: 'provider', recovery: { kind: 'none' },
      message: 'OpenCode did not deliver the steer into the running turn; it was withdrawn and nothing was applied.' } };
  }
  return { status: 'delivery_uncertain', error: { category: 'unknown', recovery: { kind: 'unknown' },
    ...(outcome === 'elsewhere'
      ? { code: 'opencode_steer_consumed_elsewhere', message: 'OpenCode delivered the steer into another execution of the session.' }
      : { code: 'opencode_steer_unconfirmed', message: 'OpenCode did not confirm whether the steer reached the turn.' }) } };
}

