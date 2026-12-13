// ------------------------------------------------------------------------------------------------
//                collaborationControl.ts - Inspecting, steering and stopping an OpenCode subagent session (D29)
// ------------------------------------------------------------------------------------------------

import type { AgentCollaborationNode } from '@agen-ai/agent-protocol';
import type { AgentCollaborationControl, AgentProviderControlCollaborationInput } from '@agen-ai/agent-runtime';

import type { OpenCodeCollaborationGraph } from './collaboration.js';
import { createOpenCodeReferenceResolver } from './contentReferences.js';
import type { OpenCodeDisplay } from './displayText.js';
import { assertOpenCodeSessionTakesImages } from './inputCapability.js';
import type { OpenCodeSessionOwner } from './sessionOwner.js';
import { awaitOpenCodeSteer, openCodeSubagentTarget, submitOpenCodeSteer } from './steering.js';
import { createOpenCodeControlDispatch, openCodeCallerWait } from './joinedCalls.js';
import { openCodeCurrentEpoch } from './teardown.js';
import { prepareOpenCodePrompt } from './turnInput.js';
import { observeOpenCodeApplication } from './applicationCallbacks.js';

/** How long a stop waits for OpenCode to report the subagent's execution interrupted. */
export const OPENCODE_COLLABORATION_STOP_CONFIRMATION_MS = 15_000;

export class OpenCodeCollaborationControlError extends Error {
  constructor(readonly reasonCode: string) {
    super('The OpenCode subagent control could not be completed.');
    this.name = 'OpenCodeCollaborationControlError';
  }
}

/**
 * A subagent is OpenCode's own child session. `steer` is OpenCode's steer delivery into its inbox, taking what a turn's
 * prompt takes, and completes once OpenCode delivered it into the execution that was running. `stop` is OpenCode's
 * interrupt of it, confirmed from the native execution event or native read-back, independently of the turn reader.
 */
export function createOpenCodeCollaborationControl(input: {
  readonly graph: OpenCodeCollaborationGraph;
  readonly display: OpenCodeDisplay;
  readonly owner: OpenCodeSessionOwner;
  readonly now: () => Date;
  readonly warn?: (reasonCode: string) => void;
}): AgentCollaborationControl {
  const { graph, display, owner } = input;
  const joinSteer = createOpenCodeControlDispatch<AgentCollaborationNode>();
  /** Admitted as it is asked; its steer or stop is authorized again as it is sent, after the application's callback. */
  async function control({ control, onProviderExecutionStarted, signal }: AgentProviderControlCollaborationInput): Promise<AgentCollaborationNode> {
    const reservation = owner.reserve('control', signal);
    try {
      const node = graph.inspect(control.collaborationId);
      const sessionId = graph.sessionOf(control.collaborationId);
      if (!node || !sessionId || control.action === 'close') throw new OpenCodeCollaborationControlError('opencode_collaboration_control_unsupported');
      if (control.action === 'inspect') {
        observeOpenCodeApplication(onProviderExecutionStarted, input.warn);
        return display.publishCollaborationNode(node);
      }
      const materialization = await openCodeCallerWait(owner.acquire(reservation), reservation.signal);
      const { ingress } = materialization.router;
      const execution = ingress.execution(sessionId);
      if (control.action === 'steer') {
        const prompt = await openCodeCallerWait(prepareOpenCodePrompt({ parts: control.parts, ...(control.summary ? { summary: control.summary } : {}),
          resolveReferences: createOpenCodeReferenceResolver(materialization.client), signal: reservation.signal }), reservation.signal);
        if (prompt.images > 0) {
          await openCodeCallerWait(assertOpenCodeSessionTakesImages(materialization, sessionId, materialization.effective(), reservation.signal), reservation.signal);
        }
        const target = openCodeSubagentTarget(ingress, sessionId);
        // OpenCode runs a steer sent to a subagent it already stopped in an execution of its own, which nothing owns.
        if (!target) throw new OpenCodeCollaborationControlError('opencode_collaboration_steer_inactive');
        observeOpenCodeApplication(onProviderExecutionStarted, input.warn);
        return await joinSteer(JSON.stringify([control.collaborationId, prompt.body]), async (callers) => {
          const inbox = await submitOpenCodeSteer({ materialization, sessionId, prompt,
            admit() {
              if (target().ended) throw new OpenCodeCollaborationControlError('opencode_collaboration_steer_inactive');
              owner.authorize(reservation, true);
            },
            callers });
          if (!inbox) throw new OpenCodeCollaborationControlError('opencode_collaboration_steer_receipt_invalid');
          const outcome = await awaitOpenCodeSteer({ ingress, inbox: materialization.inbox, inboxId: inbox, target, callers });
          if (outcome === 'withdrawn') throw new OpenCodeCollaborationControlError('opencode_collaboration_steer_not_consumed');
          if (outcome !== 'delivered') throw new OpenCodeCollaborationControlError('opencode_collaboration_steer_unconfirmed');
          return display.publishCollaborationNode(graph.inspect(control.collaborationId) ?? node);
        }, { signal: reservation.signal, onAbort: () => { throw new OpenCodeCollaborationControlError('opencode_collaboration_steer_unconfirmed'); } });
      }
      observeOpenCodeApplication(onProviderExecutionStarted, input.warn);
      const result = await openCodeCallerWait(materialization.interrupt({
        sessionId, epoch: openCodeCurrentEpoch(execution), waitMs: OPENCODE_COLLABORATION_STOP_CONFIRMATION_MS,
        application: true, signal: reservation.signal, admit: () => owner.authorize(reservation, true),
      }), reservation.signal, () => ({ kind: 'unconfirmed' as const }));
      if (result.kind === 'unconfirmed' || result.evidence === 'inactive') throw new OpenCodeCollaborationControlError('opencode_collaboration_stop_unconfirmed');
      const stopped = graph.settle(sessionId, result.evidence, input.now().toISOString(), control.collaborationId);
      if (result.evidence !== 'interrupted' || stopped?.status !== 'canceled') throw new OpenCodeCollaborationControlError('opencode_collaboration_stop_settled_otherwise');
      return display.publishCollaborationNode(stopped);
    } finally {
      reservation.release();
    }
  }
  return Object.freeze({
    kind: 'supported',
    spawnCollaboration() { throw new OpenCodeCollaborationControlError('opencode_collaboration_spawn_unsupported'); },
    controlCollaboration: control,
  });
}
