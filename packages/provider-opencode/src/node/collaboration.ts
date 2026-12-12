// ------------------------------------------------------------------------------------------------
//                collaboration.ts - OpenCode subagent sessions as a canonical collaboration graph
// ------------------------------------------------------------------------------------------------

import {
  AGENT_COLLABORATION_GRAPH_LIMITS,
  AGENT_COLLABORATION_OBJECTIVE_MAX_LENGTH,
  AGENT_COLLABORATION_TITLE_MAX_LENGTH,
  parseAgentCollaborationId,
  parseAgentIsoDateTime,
  type AgentCollaborationNode,
  type AgentCollaborationStatus,
  type AgentIsoDateTime,
} from '@agen-ai/agent-protocol';

import { openCodeTextOf } from './fittedText.js';
import { OPENCODE_SESSION_TREE_LIMIT } from './constants.js';
import type { OpenCodeDisplay } from './displayText.js';
import type { OpenCodeCollaborationIdentity } from './publication.js';
import type { OpenCodeDescendant } from './eventRouter.js';
import type { OpenCodeEvent } from './events/stream.js';
import { nativeId, nativeRecord, openCodeLocalId } from './events/types.js';
import type { OpenCodeNative } from './raw.js';
import type { OpenCodeExecutionSettled } from './teardown.js';

// ------------------------------------------------------------------------------------------------
//                Contracts
// ------------------------------------------------------------------------------------------------

export interface OpenCodeCollaborationGraph {
  /** Binds the provider session's OpenCode session; its subagents are roots, a subagent's subagents its children. */
  readonly bindRoot: (sessionId: string) => void;
  /**
   * The nodes an OpenCode event changed, in creation order. `descendant` names a subagent session OpenCode already
   * held (a resumed session's), which joins the tree without a `session.created`.
   */
  readonly observe: (event: OpenCodeEvent, occurredAt: string,
    descendant?: (sessionId: string) => OpenCodeDescendant | undefined) => readonly AgentCollaborationNode[];
  readonly isSubagent: (sessionId: string) => boolean;
  readonly inspect: (collaborationId: string) => AgentCollaborationNode | undefined;
  /** The OpenCode session a node stands for. */
  readonly sessionOf: (collaborationId: string) => string | undefined;
  /** Records native settlement even when the execution has no output reader. A terminal node keeps its outcome. */
  readonly settle: (sessionId: string, evidence: Parameters<OpenCodeExecutionSettled>[1], occurredAt: string,
    collaborationId?: string) => AgentCollaborationNode | undefined;
}

const TERMINAL = new Set<AgentCollaborationStatus>(['completed', 'failed', 'canceled']);

const EXECUTION_STATUSES: Readonly<Record<string, AgentCollaborationStatus>> = Object.freeze({
  'session.execution.started': 'running',
  'session.execution.succeeded': 'completed',
  'session.execution.failed': 'failed',
  'session.execution.interrupted': 'canceled',
  'session.deleted': 'canceled',
});

function outcomeFor(status: AgentCollaborationStatus, stoppedServer: boolean): AgentCollaborationNode['outcome'] {
  if (status === 'completed') return { kind: 'completed' };
  if (status === 'canceled') return { kind: 'canceled', reason: stoppedServer ? 'shutdown' : 'other' };
  if (status === 'failed') {
    return { kind: 'failed', error: {
      code: 'opencode_subagent_failed', message: 'The OpenCode subagent reported a failure.',
      category: 'provider', recovery: { kind: 'none' },
    } };
  }
  return undefined;
}

function laterTimestamp(occurredAt: string, previous: AgentIsoDateTime): AgentIsoDateTime {
  if (Date.parse(occurredAt) > Date.parse(previous)) return parseAgentIsoDateTime(occurredAt);
  return parseAgentIsoDateTime(new Date(Date.parse(previous) + 1).toISOString());
}

function plural(value: number, noun: string): string {
  return `${value} ${noun}${value === 1 ? '' : 's'}`;
}

// ------------------------------------------------------------------------------------------------
//                Graph
// ------------------------------------------------------------------------------------------------
/**
 * Session-scoped: node identity derives from the subagent's OpenCode session and its execution, so nodes outlive one
 * server. A terminal node never changes; a later execution of the same session is a node of its own.
 */
export function createOpenCodeCollaborationGraph(display: OpenCodeDisplay): OpenCodeCollaborationGraph {
  let root: string | null = null;
  const parents = new Map<string, string>();
  const nodesBySession = new Map<string, AgentCollaborationNode>();
  const nodesById = new Map<string, AgentCollaborationNode>();
  const sessionsById = new Map<string, string>();
  /** Executions of each session this graph knows of; a session OpenCode already held has run at least once. */
  const executions = new Map<string, number>();
  /** OpenCode's title for each session that joined without its creation (a restored subagent's). */
  const nativeTitles = new Map<string, OpenCodeNative | undefined>();
  /**
   * Each session's title as OpenCode wrote it, read once so every execution names it alike, and the number a session
   * without one is named by. Each node renders it with the credentials known when it is published (D56).
   */
  const sources = new Map<string, Readonly<{ native: OpenCodeNative | undefined; ordinal: number }>>();
  const toolCalls = new Map<string, number>();
  /** Terminal state learned by a control whose corresponding stream event may still be unread. */
  const pendingTerminals = new Set<string>();
  const observedStarts = new Set<string>();

  function identityOf(sessionId: string, title: OpenCodeNative | undefined): () => OpenCodeCollaborationIdentity {
    const source = sources.get(sessionId) ?? { native: title ?? nativeTitles.get(sessionId), ordinal: parents.size };
    sources.set(sessionId, source);
    return () => ({
      title: display.text(source.native, AGENT_COLLABORATION_TITLE_MAX_LENGTH, 'collaboration.title') ?? `OpenCode subagent ${source.ordinal}`,
      objective: display.text(source.native, AGENT_COLLABORATION_OBJECTIVE_MAX_LENGTH, 'collaboration.objective') ?? 'Delegated OpenCode task.',
    });
  }

  function remember(sessionId: string, node: AgentCollaborationNode): AgentCollaborationNode {
    nodesBySession.set(sessionId, node);
    nodesById.set(node.collaborationId, node);
    sessionsById.set(node.collaborationId, sessionId);
    return node;
  }

  function update(sessionId: string, occurredAt: string, status?: AgentCollaborationStatus, stoppedServer = false): AgentCollaborationNode | undefined {
    const previous = nodesBySession.get(sessionId);
    if (!previous) return undefined;
    const next = TERMINAL.has(previous.status) || !status ? previous.status : status;
    const calls = toolCalls.get(sessionId);
    const progress = calls === undefined ? previous.progress : plural(calls, 'tool call');
    if (next === previous.status && progress === previous.progress) return undefined;
    const updatedAt = laterTimestamp(occurredAt, previous.updatedAt);
    const outcome = previous.outcome ?? outcomeFor(next, stoppedServer);
    return remember(sessionId, Object.freeze({
      ...previous,
      status: next,
      ...(progress === undefined ? {} : { progress }),
      ...(outcome === undefined ? {} : { outcome }),
      updatedAt,
      ...(TERMINAL.has(next) ? { terminalAt: previous.terminalAt ?? updatedAt } : {}),
    }));
  }

  /**
   * One execution's node, after a running node for its parent when the parent has none to name (a restored parent
   * that has not run here yet, or whose last execution ended). The first keeps the session's own id, later ones add
   * their execution number.
   */
  function execution(sessionId: string, occurredAt: string, title: OpenCodeNative | undefined): readonly AgentCollaborationNode[] {
    const parentId = parents.get(sessionId)!;
    const live = (id: string) => { const node = nodesBySession.get(id); return node && !TERMINAL.has(node.status) ? node : undefined; };
    const ancestors = parentId === root || live(parentId) ? [] : execution(parentId, occurredAt, undefined);
    const parent = parentId === root ? undefined : live(parentId);
    if ((parentId !== root && !parent) || nodesById.size >= AGENT_COLLABORATION_GRAPH_LIMITS.maxNodes) return ancestors;
    const ordinal = (executions.get(sessionId) ?? 0) + 1;
    executions.set(sessionId, ordinal);
    const collaborationId = parseAgentCollaborationId(openCodeLocalId('collaboration', ordinal === 1 ? sessionId : `${sessionId}\u0000${ordinal}`));
    const identity = identityOf(sessionId, title);
    const shown = identity();
    display.nameCollaboration(collaborationId, identity);
    const createdAt = parseAgentIsoDateTime(occurredAt);
    toolCalls.delete(sessionId);
    return [...ancestors, remember(sessionId, Object.freeze({
      collaborationId,
      rootCollaborationId: parent?.rootCollaborationId ?? collaborationId,
      ...(parent === undefined ? {} : { parentCollaborationId: parent.collaborationId }),
      role: 'delegate',
      title: openCodeTextOf(shown.title),
      status: 'running',
      objective: openCodeTextOf(shown.objective),
      usage: { kind: 'unavailable' as const },
      createdAt,
      updatedAt: createdAt,
    }))];
  }

  /** A subagent OpenCode already held joins the tree; it ran before, so its next execution is a node of its own. */
  function restore(sessionId: string, descendant: OpenCodeDescendant | undefined): void {
    if (!descendant || parents.size >= OPENCODE_SESSION_TREE_LIMIT || (descendant.parentId !== root && !parents.has(descendant.parentId))) return;
    parents.set(sessionId, descendant.parentId);
    executions.set(sessionId, 1);
    if (descendant.title !== undefined) nativeTitles.set(sessionId, descendant.title);
  }

  /** A session and every ancestor OpenCode reported below the root, restored parent first. */
  function restoreAncestry(sessionId: string, descendant: ((sessionId: string) => OpenCodeDescendant | undefined) | undefined): void {
    const chain: (readonly [string, OpenCodeDescendant])[] = [];
    for (let current = sessionId; current !== root && !parents.has(current) && chain.length < OPENCODE_SESSION_TREE_LIMIT;) {
      const found = descendant?.(current);
      if (!found) return;
      chain.unshift([current, found]);
      current = found.parentId;
    }
    for (const [id, found] of chain) restore(id, found);
  }

  return Object.freeze<OpenCodeCollaborationGraph>({
    bindRoot(sessionId) {
      if (root !== null && root !== sessionId) throw new Error('opencode_collaboration_session_mismatch');
      root = sessionId;
    },
    observe(event, occurredAt, descendant) {
      const sessionId = nativeId(event.data.sessionID) ?? nativeId(nativeRecord(event.data.form)?.sessionID);
      if (!sessionId || root === null || sessionId === root) return [];
      if (event.type === 'session.created') {
        const parentId = nativeId(event.data.parentID);
        if (parentId && parentId !== root && !parents.has(parentId)) restoreAncestry(parentId, descendant);
        if (!parentId || nodesBySession.has(sessionId) || parents.size >= OPENCODE_SESSION_TREE_LIMIT
          || (parentId !== root && !parents.has(parentId))) return [];
        parents.set(sessionId, parentId);
        return execution(sessionId, occurredAt, event.data.title ?? event.data.agent);
      }
      if (!parents.has(sessionId)) restoreAncestry(sessionId, descendant);
      if (!parents.has(sessionId)) return [];
      const current = nodesBySession.get(sessionId);
      const status = EXECUTION_STATUSES[event.type];
      if (current && pendingTerminals.has(current.collaborationId)) {
        if (status && TERMINAL.has(status)) {
          pendingTerminals.delete(current.collaborationId);
          return [update(sessionId, occurredAt) ?? current];
        }
        if (event.type === 'session.execution.started' && observedStarts.has(current.collaborationId)) {
          pendingTerminals.delete(current.collaborationId);
        } else {
          if (event.type === 'session.execution.started') observedStarts.add(current.collaborationId);
          if (event.type === 'session.tool.called') toolCalls.set(sessionId, (toolCalls.get(sessionId) ?? 0) + 1);
          return [];
        }
      }
      if (event.type === 'session.execution.started') {
        if (!current || TERMINAL.has(current.status)) {
          const nodes = execution(sessionId, occurredAt, undefined);
          const started = nodesBySession.get(sessionId);
          if (started && !TERMINAL.has(started.status)) observedStarts.add(started.collaborationId);
          return nodes;
        }
        observedStarts.add(current.collaborationId);
      }
      if (!current) return [];
      if (event.type === 'session.tool.called') toolCalls.set(sessionId, (toolCalls.get(sessionId) ?? 0) + 1);
      const node = update(sessionId, occurredAt, status);
      return node ? [node] : [];
    },
    isSubagent: (sessionId) => parents.has(sessionId),
    inspect: (collaborationId) => nodesById.get(collaborationId),
    sessionOf: (collaborationId) => sessionsById.get(collaborationId),
    settle(sessionId, evidence, occurredAt, collaborationId) {
      const node = nodesBySession.get(sessionId);
      if (collaborationId !== undefined && node?.collaborationId !== collaborationId) return nodesById.get(collaborationId);
      if (!node || TERMINAL.has(node.status) || evidence === 'inactive') return node;
      const status = evidence === 'succeeded' ? 'completed' : evidence === 'failed' ? 'failed' : 'canceled';
      const settled = update(sessionId, occurredAt, status, evidence === 'server_stopped');
      if (settled && evidence !== 'server_stopped') pendingTerminals.add(settled.collaborationId);
      return settled ?? node;
    },
  });
}
