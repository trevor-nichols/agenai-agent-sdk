// ------------------------------------------------------------------------------------------------
//                mapper.ts - One OpenCode event as canonical outputs and the turn facts it carries
// ------------------------------------------------------------------------------------------------

import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

import type { OpenCodeCollaborationGraph } from '../collaboration.js';
import type { OpenCodeDescendant } from '../eventRouter.js';
import { openCodeExecutionEnd } from '../ingressLedger.js';
import { openCodeNativeCallback, type OpenCodeNativeCallback } from '../nativeCallbacks.js';
import type { OpenCodeRawText } from '../raw.js';
import { completeOpenCodeCompaction, isOpenCodeCompactionEvent, mapOpenCodeCompactionEvent } from './compactionItems.js';
import { completeOpenCodeContent, endOpenCodeAttempt, isOpenCodeContentEvent, mapOpenCodeContentEvent } from './content.js';
import { mapOpenCodeTodoEvent } from './plan.js';
import { mapOpenCodeRetry } from './retry.js';
import type { OpenCodeEvent } from './stream.js';
import { observeOpenCodePermission, observeOpenCodePermissionReply, openCodeToolKey } from './toolEvidence.js';
import { closeOpenCodeTools, isOpenCodeToolEvent, mapOpenCodeToolEvent, observeOpenCodeShell, openCodeToolEnded,
  type OpenCodeToolMappingInput } from './tools.js';
import type { OpenCodeToolOutcome } from './toolOutcome.js';
import {
  nativeId,
  nativeRecord,
  nativeSessionIdOf,
  openCodeOutput,
  openCodeProviderRefs,
  openCodeSessionScope,
  openCodeSessionScopes,
  type OpenCodeTurnContext,
  type OpenCodeTurnState,
} from './types.js';

// ------------------------------------------------------------------------------------------------
//                Contracts
// ------------------------------------------------------------------------------------------------

export type OpenCodeTerminal = Readonly<{ outcome: 'completed' | 'failed' | 'canceled'; errorType?: string }>;

export interface OpenCodeMappedEvent {
  readonly outputs: readonly AgentProviderOutput[];
  /** OpenCode delivered this turn's prompt into an execution. */
  readonly delivered?: true;
  readonly terminal?: OpenCodeTerminal;
  readonly ask?: OpenCodeNativeCallback;
  /** OpenCode settled a request itself (another client answered, or a reject settled its siblings). */
  readonly settled?: string;
  /** A tool call ended with OpenCode's status, so a request OpenCode held for it no longer waits. */
  /** OpenCode ended a call; `open` while its evidence settles nothing. */
  readonly toolEnded?: Readonly<{ key: string; status: OpenCodeToolOutcome }>;
  /** An OpenCode session stopped executing, so its requests no longer wait. */
  readonly sessionStopped?: Readonly<{ sessionId: string; status: 'failed' | 'canceled' }>;
}

export interface OpenCodeEventMapping {
  readonly context: OpenCodeTurnContext;
  readonly state: OpenCodeTurnState;
  readonly graph: OpenCodeCollaborationGraph;
  readonly occurredAt: string;
  readonly workspace: string;
  readonly mcpServers: readonly OpenCodeRawText[];
  /** The inbox id of this turn's prompt, once OpenCode accepted it. */
  readonly inboxId: string | undefined;
  readonly delivered: boolean;
  /** Subagent sessions OpenCode already held, which this provider session did not see created. */
  readonly descendant?: (sessionId: string) => OpenCodeDescendant | undefined;
}

const TERMINAL_OUTCOMES: Readonly<Record<string, OpenCodeTerminal['outcome']>> = Object.freeze({
  'session.execution.succeeded': 'completed',
  'session.execution.failed': 'failed',
  'session.execution.interrupted': 'canceled',
});

const SAFE_ERROR_TYPE = /^[a-z][a-z0-9._-]{0,80}$/u;

function sessionStopped(sessionId: string, event: OpenCodeEvent): OpenCodeMappedEvent['sessionStopped'] {
  const end = openCodeExecutionEnd(event);
  if (!end) return undefined;
  // An execution's success does not confirm an unfinished request subject's outcome.
  return { sessionId, status: end === 'interrupted' || end === 'deleted' ? 'canceled' : 'failed' };
}

// ------------------------------------------------------------------------------------------------
//                Each Session's Items
// ------------------------------------------------------------------------------------------------

/** One session's items, the bound session's or a subagent's, mapped in that session's scope. */
function itemOutputs(scope: OpenCodeEventMapping, event: OpenCodeEvent): OpenCodeMappedEvent {
  if (event.type === 'session.step.started' && typeof event.data.agent === 'string') scope.state.agent = event.data.agent;
  if (event.type === 'session.retry.scheduled') {
    return { outputs: [...endOpenCodeAttempt({ ...scope, event }), mapOpenCodeRetry(scope.context, scope.occurredAt, event)] };
  }
  if (isOpenCodeContentEvent(event.type)) return { outputs: mapOpenCodeContentEvent({ ...scope, event }) };
  if (isOpenCodeToolEvent(event.type)) {
    const key = openCodeToolKey(scope.context.nativeSessionId, nativeId(event.data.id) ?? '');
    const tool = scope.state.tools.get(key);
    const outputs = [...mapOpenCodeToolEvent({ ...scope, event }), ...(tool ? mapOpenCodeTodoEvent({ ...scope, event }) : [])];
    const ended = openCodeToolEnded(scope, scope.context.nativeSessionId, event);
    return { outputs, ...(ended ? { toolEnded: ended } : {}) };
  }
  if (isOpenCodeCompactionEvent(event.type)) return { outputs: mapOpenCodeCompactionEvent({ ...scope, event }) };
  return { outputs: [] };
}

function rootOutputs(mapping: OpenCodeEventMapping, event: OpenCodeEvent): OpenCodeMappedEvent {
  if (event.type === 'session.inbox.delivered' && nativeId(event.data.inboxID) === mapping.inboxId) {
    return { outputs: [], delivered: true };
  }
  // Another client cancelled the prompt OpenCode had not delivered yet: it will never run.
  if (event.type === 'session.inbox.cancelled' && !mapping.delivered && nativeId(event.data.inboxID) === mapping.inboxId) {
    return { outputs: [], terminal: { outcome: 'canceled' } };
  }
  if (event.type === 'session.execution.started') mapping.state.executionStarted = true;
  const outcome = TERMINAL_OUTCOMES[event.type];
  // OpenCode can fail or stop an execution before delivering the prompt (an unknown agent, say); the
  // prompt stays in OpenCode's inbox for its next execution, and this turn ends with that outcome.
  if (outcome !== undefined && (mapping.delivered || (outcome !== 'completed' && mapping.state.executionStarted))) {
    const type = nativeRecord(event.data.error)?.type;
    return { outputs: [], terminal: { outcome, ...(typeof type === 'string' && SAFE_ERROR_TYPE.test(type) ? { errorType: type } : {}) } };
  }
  if (!mapping.delivered) return { outputs: [] };
  return itemOutputs(mapping, event);
}

/** The scope a session's requests, their subjects and previews live in: a subagent's own, the bound session's for any other. */
export function openCodeAskingScope<T extends OpenCodeToolMappingInput>(mapping: T, graph: OpenCodeCollaborationGraph, sessionId: string): T {
  return graph.isSubagent(sessionId) ? openCodeSessionScope(mapping, sessionId) : mapping;
}

/**
 * A subagent's events, whenever the turn reads them: OpenCode runs subagents in the background, so a child's work
 * between two turns, or before this turn's prompt was delivered, is the child's own and is published in this turn, in
 * the child's own scope. The end of the child's own execution ends the parts and calls it left open, at that end.
 */
function subagentOutputs(mapping: OpenCodeEventMapping, sessionId: string, event: OpenCodeEvent): readonly AgentProviderOutput[] {
  const scope = openCodeSessionScope(mapping, sessionId);
  const ended = TERMINAL_OUTCOMES[event.type];
  if (ended) {
    return [...completeOpenCodeContent({ ...scope, closedBy: ended }), ...closeOpenCodeTools({ ...scope, closedBy: ended }),
      ...completeOpenCodeCompaction({ ...scope, closedBy: ended })];
  }
  return itemOutputs(scope, event).outputs;
}

// ------------------------------------------------------------------------------------------------
//                Any Session In The Tree
// ------------------------------------------------------------------------------------------------

/**
 * A subagent's node published before a credential in it was known stays as published, which the protocol requires (its
 * identity and outcome for good, its progress until its next observation); as soon as the credential is known the
 * application is told, without the credential, so it can scrub its own copy. The node (`context.component`, its
 * collaboration id) and the field (`context.operation`) travel in fields no display policy rewrites; only the prose
 * can fall back to the withheld form.
 */
export function openCodeLateFieldWarnings(mapping: Pick<OpenCodeEventMapping, 'context' | 'occurredAt'>, event?: OpenCodeEvent): AgentProviderOutput[] {
  return mapping.context.display.latePublishedFields().map(({ collaborationId, field }) => {
    const settled = field !== 'progress';
    const context = { component: collaborationId, operation: field };
    return openCodeOutput(mapping.context, mapping.occurredAt, { type: 'runtime.warning', providerRefs: openCodeProviderRefs(mapping.context),
      payload: settled
        ? { code: field === 'outcome' ? 'opencode_credential_learned_after_publication' : 'opencode_credential_learned_after_identity', context,
          message: `A credential became known after OpenCode's subagent ${collaborationId} published its ${field}, which the protocol keeps as first published.` }
        : { code: 'opencode_credential_learned_after_publication', context,
          message: `A credential became known after OpenCode's subagent ${collaborationId} published its ${field}, which stays as published; its next update has the credential replaced.` },
    }, event);
  });
}

/**
 * The bound session's and each subagent's events become their own items; every tree event may change the collaboration
 * graph or a waiting request. A session outside the graph maps to no item.
 */
export function mapOpenCodeEvent(mapping: OpenCodeEventMapping, event: OpenCodeEvent): OpenCodeMappedEvent {
  const collaboration = [...openCodeLateFieldWarnings(mapping, event), ...mapping.graph.observe(event, mapping.occurredAt, mapping.descendant).map((node) =>
    openCodeOutput(mapping.context, mapping.occurredAt, { type: 'collaboration.updated', providerRefs: openCodeProviderRefs(mapping.context), payload: { node } }, event))];
  if (event.type === 'shell.created' || event.type === 'shell.exited') {
    const owner = nativeSessionIdOf(event);
    const scopes = owner ? [openCodeAskingScope(mapping, mapping.graph, owner)] : openCodeSessionScopes(mapping);
    return { outputs: [...collaboration, ...observeOpenCodeShell(scopes, event)] };
  }
  const sessionId = nativeId(event.data.sessionID) ?? nativeId(nativeRecord(event.data.form)?.sessionID);
  if (event.type === 'permission.asked' || event.type === 'form.created') {
    if (sessionId) observeOpenCodePermission(openCodeAskingScope(mapping, mapping.graph, sessionId).state, event);
    const ask = openCodeNativeCallback(event);
    return { outputs: collaboration, ...(ask ? { ask } : {}) };
  }
  if (event.type === 'permission.replied' || event.type === 'form.replied' || event.type === 'form.cancelled') {
    if (sessionId) observeOpenCodePermissionReply(openCodeAskingScope(mapping, mapping.graph, sessionId).state, event);
    const settled = nativeId(event.data.requestID) ?? nativeId(event.data.id);
    return { outputs: collaboration, ...(settled ? { settled } : {}) };
  }
  const stopped = sessionId ? sessionStopped(sessionId, event) : undefined;
  if (sessionId === mapping.context.nativeSessionId) {
    const root = rootOutputs(mapping, event);
    return { ...root, outputs: [...collaboration, ...root.outputs], ...(stopped ? { sessionStopped: stopped } : {}) };
  }
  const own = sessionId && mapping.graph.isSubagent(sessionId) ? subagentOutputs(mapping, sessionId, event) : [];
  const ended = sessionId ? openCodeToolEnded(openCodeAskingScope(mapping, mapping.graph, sessionId), sessionId, event) : undefined;
  return { outputs: [...collaboration, ...own], ...(ended ? { toolEnded: ended } : {}), ...(stopped ? { sessionStopped: stopped } : {}) };
}
