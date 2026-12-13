// ------------------------------------------------------------------------------------------------
//                compactionItems.ts - OpenCode's compactions as context-compaction items, a subagent's across parent turns
// ------------------------------------------------------------------------------------------------

import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

import { OPENCODE_COMPACTION_END_TRIGGER, OPENCODE_COMPACTION_TRIGGER } from '../tolerance.js';
import type { OpenCodeEvent } from './stream.js';
import { openCodeClosedStatus, type OpenCodeClosure } from './toolOutcome.js';
import { nativeId, openCodeItemId, openCodeOutput, openCodeProviderRefs, type OpenCodeCompactionState, type OpenCodeTurnContext,
  type OpenCodeTurnState } from './types.js';

interface Scope {
  readonly context: OpenCodeTurnContext;
  readonly state: OpenCodeTurnState;
  readonly occurredAt: string;
}

const COMPACTION_EVENTS = new Set(['session.compaction.started', 'session.compaction.ended', 'session.compaction.failed']);

export function isOpenCodeCompactionEvent(type: string): boolean {
  return COMPACTION_EVENTS.has(type);
}

function output(scope: Scope, compaction: OpenCodeCompactionState, status: 'in_progress' | 'completed' | 'failed' | 'canceled',
  event?: OpenCodeEvent): AgentProviderOutput {
  return openCodeOutput(scope.context, scope.occurredAt, {
    type: status === 'in_progress' ? 'item.started' : 'item.completed',
    providerRefs: openCodeProviderRefs(scope.context, compaction.reference),
    payload: { itemId: compaction.itemId, itemKind: 'context_compaction', status, title: 'Context compaction', details: { trigger: compaction.trigger } },
  }, event);
}

/** The compaction this scope's session has open: this turn's item, or a continuation item of the one an earlier turn carried. */
function open(scope: Scope, event?: OpenCodeEvent): Readonly<{ compaction: OpenCodeCompactionState; opened: AgentProviderOutput[] }> | undefined {
  if (scope.state.compaction) return { compaction: scope.state.compaction, opened: [] };
  const carried = scope.state.carried.compactions.get(scope.context.nativeSessionId);
  if (!carried) return undefined;
  scope.state.carried.compactions.delete(scope.context.nativeSessionId);
  const compaction = { itemId: openCodeItemId(scope.context, 'compaction', `${carried.reference}:continuation`), trigger: carried.trigger,
    reference: `${carried.reference}:continuation` };
  scope.state.compaction = compaction;
  return { compaction, opened: [output(scope, compaction, 'in_progress', event)] };
}

/** One item per compaction, named at its start and settled by its end or failure, whatever the end carries. */
export function mapOpenCodeCompactionEvent(scope: Scope & { readonly event: OpenCodeEvent }): readonly AgentProviderOutput[] {
  const { state, event } = scope;
  const previous = open(scope, event);
  if (event.type === 'session.compaction.started') {
    const outputs = previous ? [...previous.opened, output(scope, previous.compaction, 'failed', event)] : [];
    state.compactions = (state.compactions ?? 0) + 1;
    const itemId = openCodeItemId(scope.context, 'compaction', nativeId(event.data.inputID) ?? `automatic:${state.compactions}`);
    state.compaction = { itemId, trigger: OPENCODE_COMPACTION_TRIGGER.read(event.data.reason), reference: itemId };
    return [...outputs, output(scope, state.compaction, 'in_progress', event)];
  }
  const itemId = openCodeItemId(scope.context, 'compaction', nativeId(event.data.inputID) ?? 'automatic');
  const ended = previous?.compaction ?? { itemId, trigger: OPENCODE_COMPACTION_END_TRIGGER.read(event.data.reason), reference: itemId };
  state.compaction = undefined;
  return [...previous?.opened ?? [], output(scope, ended, event.type === 'session.compaction.ended' ? 'completed' : 'failed', event)];
}

/**
 * A compaction OpenCode has not ended, at the end of a turn or operation, or of a subagent's own execution. A
 * subagent's outlives a turn whose execution OpenCode ended while the connection stays (`continuing`): its item ends as
 * this turn's segment, and the compaction continues in the next turn's item. Any other ends here at the closure's status.
 */
export function completeOpenCodeCompaction(scope: Scope & { readonly closedBy: OpenCodeClosure; readonly continuing?: boolean }): readonly AgentProviderOutput[] {
  const carried = scope.continuing === true && scope.context.boundSessionId !== undefined;
  const current = carried ? (scope.state.compaction ? { compaction: scope.state.compaction, opened: [] } : undefined) : open(scope);
  if (!current) return [];
  scope.state.compaction = undefined;
  if (carried) {
    scope.state.carried.compactions.set(scope.context.nativeSessionId,
      { ...current.compaction, reference: current.compaction.reference.replace(/:continuation$/u, '') });
  }
  return [...current.opened, output(scope, current.compaction, carried ? 'completed' : openCodeClosedStatus(scope.closedBy))];
}
