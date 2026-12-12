// ------------------------------------------------------------------------------------------------
//                steering.ts - Input into the running turn, delivered only when Claude consumes it
// ------------------------------------------------------------------------------------------------
// Recorded on 2.1.328: a user message pushed without `priority` while a turn runs is queued, then folded
// into that turn (command_lifecycle `started` before the turn's result, and the result lists both
// prompt uuids). Queue admission is not delivery (checklist 3). If the turn ends first, the provider
// withdraws the message with Claude's own cancel_async_message, so it never starts a turn nobody owns.
// A close never waits on that reply: the withdrawal is started, the connection closes, and its end
// settles the input (abandon).

import type { AgentTurnSteeringResult } from '@agen-ai/agent-runtime';

import { claudeCodeError } from '../errors.js';
import type { ClaudeCodeWriteOwner } from './callerWait.js';
import type { ClaudeCodeSettled } from './sent.js';

interface Steer {
  readonly turnOrdinal: number;
  readonly owner: ClaudeCodeWriteOwner;
  readonly resolve: (result: AgentTurnSteeringResult) => void;
}

const rejected = (code: string, message: string): AgentTurnSteeringResult =>
  ({ status: 'rejected', error: claudeCodeError(code, message, 'invalid_request') });
const uncertain = (code: string, message: string): AgentTurnSteeringResult =>
  ({ status: 'delivery_uncertain', error: claudeCodeError(code, message, 'provider', { kind: 'unknown' }) });

/** `withdraw`: Claude's `cancelAsyncMessage` for queued input, sent (sent.ts); undefined where this Claude Code cannot withdraw. */
export function createClaudeCodeSteering(withdraw: (uuid: string, owner: ClaudeCodeWriteOwner) => Promise<ClaudeCodeSettled<boolean>> | undefined) {
  const steers = new Map<string, Steer>();

  function settle(uuid: string, result: AgentTurnSteeringResult): void {
    const steer = steers.get(uuid);
    if (!steer) return;
    steers.delete(uuid);
    steer.resolve(result);
  }

  return Object.freeze({
    track(uuid: string, turnOrdinal: number, owner: ClaudeCodeWriteOwner): Promise<AgentTurnSteeringResult> {
      return new Promise((resolve) => steers.set(uuid, { turnOrdinal, owner, resolve }));
    },
    /** command_lifecycle for a steering uuid: `started` inside its turn is consumption. */
    lifecycle(uuid: string, phase: string, activeOrdinal: number | undefined): void {
      const steer = steers.get(uuid);
      if (!steer) return;
      if (phase === 'started' && steer.turnOrdinal === activeOrdinal) settle(uuid, { status: 'delivered' });
      else if (phase === 'cancelled') settle(uuid, rejected('claude_code_steering_withdrawn', 'Claude Code withdrew the input before the turn used it.'));
    },
    /**
     * The turn ended: its result's uuids are the last consumption evidence; the rest are withdrawn natively.
     * Resolves without the withdrawal's reply once `closing` does, leaving those inputs to `abandon`.
     */
    async turnEnded(turnOrdinal: number, consumed: ReadonlySet<string>, closing: Promise<void>): Promise<void> {
      const pending = [...steers.entries()].filter(([, steer]) => steer.turnOrdinal === turnOrdinal);
      const closed = closing.then(() => 'closing' as const);
      await Promise.all(pending.map(async ([uuid, steer]) => {
        if (consumed.has(uuid)) return settle(uuid, { status: 'delivered' });
        const sent = withdraw(uuid, steer.owner);
        if (!sent) {
          return settle(uuid, uncertain('claude_code_steering_unconfirmed', 'The turn ended before Claude Code used the input, and this Claude Code cannot withdraw it.'));
        }
        const withdrawal = sent.then((outcome) => (outcome.kind === 'answered' && outcome.value
          ? rejected('claude_code_steering_not_consumed', 'The turn ended before Claude Code used the input; it was withdrawn.')
          : uncertain('claude_code_steering_unconfirmed', 'The turn ended before Claude Code confirmed the input.')));
        const outcome = await Promise.race([withdrawal, closed]);
        if (outcome !== 'closing') settle(uuid, outcome);
      }));
    },
    /** Closing or exit can prevent a confirmation without deciding whether the sent input was consumed. */
    abandon(reason: 'closed' | 'failed'): void {
      const message = reason === 'closed' ? 'The session closed before Claude Code confirmed the input.'
        : 'Claude Code exited before confirming the input.';
      for (const uuid of steers.keys()) settle(uuid, uncertain('claude_code_steering_unconfirmed', message));
    },
  });
}

export type ClaudeCodeSteering = ReturnType<typeof createClaudeCodeSteering>;
