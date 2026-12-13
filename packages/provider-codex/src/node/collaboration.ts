// ------------------------------------------------------------------------------------------------
//                collaboration.ts - Native Codex subagents as a canonical collaboration graph
// ------------------------------------------------------------------------------------------------

import { isDeepStrictEqual } from 'node:util';

import {
  AGENT_COLLABORATION_OBJECTIVE_MAX_LENGTH,
  AGENT_COLLABORATION_PROGRESS_MAX_LENGTH,
  AGENT_COLLABORATION_RESULT_REFERENCES_MAX_LENGTH,
  AGENT_COLLABORATION_TITLE_MAX_LENGTH,
  AGENT_PROTOCOL_TEXT_MAX_LENGTH,
  compareStringsByUnicodeCodePoint,
  parseAgentCollaborationId,
  parseAgentIsoDateTime,
  type AgentArtifactId,
  type AgentCollaborationNode,
  type AgentCollaborationStatus,
  type AgentGeneratedResourceId,
  type AgentIsoDateTime,
} from '@agen-ai/agent-protocol';

import { lastPublishedCodexCollaboration, trackCodexCollaborationPublication } from './collaborationPublication.js';
import { retainCodexNativeText } from './displayText.js';
import { codexLocalId } from './mapperEvent.js';
import { COLLABORATION_TOOL_SUMMARIES } from './mapperNativeItems.js';
import type { CodexJsonObject } from './protocol.js';
import { codexRecord, codexString } from './protocol.js';

// ------------------------------------------------------------------------------------------------
//                Contracts
// ------------------------------------------------------------------------------------------------

export interface CodexCollaborationGraph {
  /**
   * Returns the nodes a native collab tool call or subagent activity changed, in creation order. The
   * thread that reported the item is the parent of the subagents it spawns; the main thread's are roots.
   */
  readonly observe: (input: {
    readonly item: CodexJsonObject;
    readonly providerThreadId: string;
    readonly itemThreadId: string;
    readonly occurredAt: string;
  }) => readonly AgentCollaborationNode[];
  /** A new native turn on an already settled child starts a separate execution. */
  readonly startTurn: (threadId: string, turnId: string, occurredAt: string) => AgentCollaborationNode | undefined;
  readonly finishTurn: (threadId: string, turnId: string, occurredAt: string, status: 'completed' | 'failed' | 'canceled', message?: NativeWording) => AgentCollaborationNode | undefined;
  /** Codex's nickname for a subagent thread (`thread/started`), the title of a node created after it. */
  readonly name: (threadId: string, nickname: unknown) => void;
  /** A result a subagent thread produced; returns its node when the node can list it now. */
  readonly result: (input: {
    readonly threadId: string;
    readonly resourceId: AgentGeneratedResourceId;
    readonly artifactId?: AgentArtifactId;
    readonly occurredAt: string;
  }) => AgentCollaborationNode | undefined;
  readonly inspect: (collaborationId: string) => AgentCollaborationNode | undefined;
}

/** What a subagent produced, listed on its node once the node is terminal; the protocol fixes the list once it is set. */
interface ThreadResults {
  readonly artifactIds: Set<AgentArtifactId>;
  readonly resourceIds: Set<AgentGeneratedResourceId>;
}

type NativeAgentStatus = Readonly<{ status: AgentCollaborationStatus; closed?: true }>;
type NativeWording = ReturnType<typeof retainCodexNativeText>;
type Identity = Pick<AgentCollaborationNode, 'title' | 'objective'>;

export function retainCodexCollaborationProgress(message: unknown): NativeWording {
  return retainCodexNativeText(message, { role: 'subagent_progress', maxLength: AGENT_PROTOCOL_TEXT_MAX_LENGTH, canonical: true });
}

/** A subagent reported before its sender's own node, with the latest state reported for it meanwhile. */
interface WaitingSpawn {
  readonly senderThreadId: string;
  readonly objective: NativeWording;
  readonly occurredAt: string;
  updatedAt: string;
  status?: NativeAgentStatus;
  progress?: NativeWording;
}

const WAITING_SPAWN_LIMIT = 1_024;

// ------------------------------------------------------------------------------------------------
//                Native Status Vocabulary
// ------------------------------------------------------------------------------------------------

const TERMINAL = new Set<AgentCollaborationStatus>(['completed', 'failed', 'canceled']);

function agentStatus(value: unknown): NativeAgentStatus | undefined {
  switch (codexString(value)) {
    case 'pendingInit': return { status: 'starting' };
    case 'running': return { status: 'running' };
    case 'completed': return { status: 'completed' };
    case 'errored':
    case 'notFound': return { status: 'failed' };
    case 'interrupted': return { status: 'canceled' };
    case 'shutdown': return { status: 'canceled', closed: true };
    default: return undefined;
  }
}

function activityStatus(value: unknown): NativeAgentStatus | undefined {
  switch (codexString(value)) {
    case 'started':
    case 'interacted': return { status: 'running' };
    case 'interrupted': return { status: 'canceled' };
    case 'completed': return { status: 'completed' };
    default: return undefined;
  }
}

/** Codex does not say who interrupted a subagent; a failed one carries Codex's own message when it sent one. */
function outcomeFor(status: AgentCollaborationStatus, closed: boolean, message: string | undefined): AgentCollaborationNode['outcome'] {
  if (status === 'completed') return { kind: 'completed' };
  if (status === 'canceled') return { kind: 'canceled', reason: closed ? 'shutdown' : 'other' };
  if (status === 'failed') {
    return {
      kind: 'failed',
      error: {
        code: 'codex_subagent_failed',
        message: message ?? 'The Codex subagent reported an error.',
        category: 'provider',
        recovery: { kind: 'none' },
      },
    };
  }
  return undefined;
}

const sorted = <T extends string>(ids: ReadonlySet<T>): readonly T[] | undefined =>
  ids.size === 0 ? undefined : [...ids].sort(compareStringsByUnicodeCodePoint);

function laterTimestamp(occurredAt: string, previous: AgentIsoDateTime | undefined): AgentIsoDateTime {
  const observed = Date.parse(occurredAt);
  if (previous === undefined || observed > Date.parse(previous)) return parseAgentIsoDateTime(occurredAt);
  return parseAgentIsoDateTime(new Date(Date.parse(previous) + 1).toISOString());
}

// ------------------------------------------------------------------------------------------------
//                Graph
// ------------------------------------------------------------------------------------------------

/** Session-scoped: one live execution per child thread, with settled executions retained by identity. */
export function createCodexCollaborationGraph(): CodexCollaborationGraph {
  const nodesByThread = new Map<string, AgentCollaborationNode>();
  const nodesById = new Map<string, AgentCollaborationNode>();
  const nativeTurns = new Map<string, string>();
  const earlyEnds = new Map<string, Readonly<{ status: NativeAgentStatus; message?: NativeWording; occurredAt: string }>>();
  const progressSources = new Map<string, NonNullable<NativeWording>>();
  const store = (thread: string, node: AgentCollaborationNode, readIdentity?: () => Identity) => {
    const readProgress = progressSources.get(node.collaborationId);
    trackCodexCollaborationPublication(node, nodesById.get(node.collaborationId), {
      readIdentity, readProgress,
    });
    nodesByThread.set(thread, node);
    nodesById.set(node.collaborationId, node);
  };

  const waiting = new Map<string, WaitingSpawn>();
  const nicknames = new Map<string, NonNullable<NativeWording>>();
  const results = new Map<string, ThreadResults>();
  /** Result references for a node becoming terminal without any yet. */
  const listed = (threadId: string, previous: AgentCollaborationNode, status: AgentCollaborationStatus) => {
    const produced = results.get(threadId);
    if (!produced || !TERMINAL.has(status) || previous.artifactIds !== undefined || previous.resourceIds !== undefined) return {};
    const artifactIds = sorted(produced.artifactIds);
    const resourceIds = sorted(produced.resourceIds);
    return { ...(artifactIds ? { artifactIds } : {}), ...(resourceIds ? { resourceIds } : {}) };
  };

  function update(input: {
    readonly threadId: string;
    readonly occurredAt: string;
    readonly status?: NativeAgentStatus;
    readonly progress?: NativeWording;
    /** Activity this graph cannot classify still publishes the node, so its evidence reaches the application. */
    readonly touched?: true;
  }): AgentCollaborationNode | undefined {
    const previous = nodesByThread.get(input.threadId);
    if (!previous) {
      const spawned = waiting.get(input.threadId);
      if (!spawned) return undefined;
      spawned.updatedAt = input.occurredAt;
      if (input.status && !(spawned.status && TERMINAL.has(spawned.status.status))) spawned.status = input.status;
      if (input.progress !== undefined) spawned.progress = input.progress;
      return undefined;
    }
    const terminal = TERMINAL.has(previous.status);
    const status = terminal || !input.status ? previous.status : input.status.status;
    const closing = previous.closedAt === undefined && input.status?.closed === true;
    if (input.progress) progressSources.set(previous.collaborationId, input.progress);
    const readProgress = progressSources.get(previous.collaborationId);
    const outcome = previous.outcome ?? outcomeFor(status, closing, readProgress?.() ?? previous.progress);
    const progress = readProgress?.(AGENT_COLLABORATION_PROGRESS_MAX_LENGTH);
    const candidate = {
      ...previous,
      status,
      ...(progress === undefined ? {} : { progress }),
      ...(outcome === undefined ? {} : { outcome }),
      ...listed(input.threadId, previous, status),
    };
    if (!closing && input.touched !== true && isDeepStrictEqual(candidate, previous)) return undefined;
    const updatedAt = laterTimestamp(input.occurredAt, previous.updatedAt);
    const node: AgentCollaborationNode = Object.freeze({
      ...candidate,
      updatedAt,
      ...(TERMINAL.has(status) ? { terminalAt: previous.terminalAt ?? updatedAt } : {}),
      ...(closing || previous.closedAt !== undefined ? { closedAt: previous.closedAt ?? updatedAt } : {}),
    });
    store(input.threadId, node);
    return node;
  }

  /**
   * The main thread's subagents are roots. A subagent whose sender has no node yet waits for it, because
   * a reported node's parent never changes; if the sender's spawn is never reported, neither is it.
   */
  function spawn(input: {
    readonly threadId: string;
    readonly senderThreadId: string | undefined;
    readonly providerThreadId: string;
    readonly objective: NativeWording;
    readonly occurredAt: string;
  }): readonly AgentCollaborationNode[] {
    if (nodesByThread.has(input.threadId) || waiting.has(input.threadId)) return [];
    const collaborationId = parseAgentCollaborationId(codexLocalId('collaboration', input.threadId));
    const sender = input.senderThreadId === input.providerThreadId ? undefined : input.senderThreadId;
    const parent = sender === undefined ? undefined : nodesByThread.get(sender);
    if (sender !== undefined && !parent) {
      if (waiting.size < WAITING_SPAWN_LIMIT) {
        waiting.set(input.threadId, { senderThreadId: sender, objective: input.objective, occurredAt: input.occurredAt, updatedAt: input.occurredAt });
      }
      return [];
    }
    const createdAt = parseAgentIsoDateTime(input.occurredAt);
    const nickname = nicknames.get(input.threadId);
    const defaultTitle = `Codex subagent ${nodesByThread.size + 1}`;
    const readIdentity = (): Identity => ({
      title: nickname?.() ?? defaultTitle,
      objective: input.objective?.() ?? 'Delegated Codex task.',
    });
    const node: AgentCollaborationNode = Object.freeze({
      collaborationId,
      rootCollaborationId: parent?.rootCollaborationId ?? collaborationId,
      ...(parent === undefined ? {} : { parentCollaborationId: parent.collaborationId }),
      role: 'delegate',
      ...readIdentity(),
      status: 'starting',
      usage: { kind: 'unavailable' as const },
      createdAt,
      updatedAt: createdAt,
    });
    store(input.threadId, node, readIdentity);
    const earlyEnd = earlyEnds.get(input.threadId);
    earlyEnds.delete(input.threadId);
    const observed = earlyEnd === undefined ? node : update({
      threadId: input.threadId, occurredAt: earlyEnd.occurredAt, status: earlyEnd.status, progress: earlyEnd.message,
    }) ?? node;
    return [observed, ...release(input.threadId, input.providerThreadId)];
  }

  function release(senderThreadId: string, providerThreadId: string): readonly AgentCollaborationNode[] {
    const released: AgentCollaborationNode[] = [];
    for (const [threadId, spawned] of [...waiting]) {
      if (spawned.senderThreadId !== senderThreadId) continue;
      waiting.delete(threadId);
      released.push(...spawn({ threadId, senderThreadId, providerThreadId, objective: spawned.objective, occurredAt: spawned.occurredAt }));
      const updated = update({ threadId, occurredAt: spawned.updatedAt, status: spawned.status, progress: spawned.progress });
      if (updated) released.push(updated);
    }
    return released;
  }

  return Object.freeze<CodexCollaborationGraph>({
    observe({ item, providerThreadId, itemThreadId, occurredAt }) {
      const changed: AgentCollaborationNode[] = [];
      const record = (node: AgentCollaborationNode | undefined) => {
        if (!node) return;
        const index = changed.findIndex((candidate) => candidate.collaborationId === node.collaborationId);
        if (index >= 0) changed[index] = node;
        else changed.push(node);
      };
      if (item.type === 'collabAgentToolCall') {
        const senderThreadId = codexString(item.senderThreadId) ?? itemThreadId;
        const receivers = Array.isArray(item.receiverThreadIds)
          ? item.receiverThreadIds.flatMap((id) => codexString(id) ? [codexString(id)!] : [])
          : [];
        const tool = codexString(item.tool);
        // A tool this provider does not know may have started its receivers: unseen ones become subagents.
        if (tool === 'spawnAgent' || tool === undefined || !Object.hasOwn(COLLABORATION_TOOL_SUMMARIES, tool)) {
          const objective = retainCodexNativeText(item.prompt, {
            role: 'subagent_objective', maxLength: AGENT_COLLABORATION_OBJECTIVE_MAX_LENGTH, canonical: true,
          });
          for (const threadId of receivers) {
            for (const node of spawn({ threadId, senderThreadId, providerThreadId, objective, occurredAt })) record(node);
          }
        }
        const states = codexRecord(item.agentsStates);
        for (const threadId of [...new Set([...receivers, ...Object.keys(states)])]) {
          const state = codexRecord(states[threadId]);
          record(update({
            threadId,
            occurredAt,
            status: agentStatus(state.status),
            progress: retainCodexCollaborationProgress(state.message),
          }));
        }
      } else if (item.type === 'subAgentActivity') {
        const threadId = codexString(item.agentThreadId);
        if (threadId) {
          for (const node of spawn({ threadId, senderThreadId: itemThreadId, providerThreadId, objective: undefined, occurredAt })) record(node);
          const status = activityStatus(item.kind);
          record(update({ threadId, occurredAt, ...(status === undefined ? { touched: true } : { status }) }));
        }
      }
      return changed;
    },
    startTurn(threadId, turnId, occurredAt) {
      if (nativeTurns.get(threadId) === turnId) return undefined;
      nativeTurns.set(threadId, turnId);
      const previous = nodesByThread.get(threadId);
      if (!previous || !TERMINAL.has(previous.status)) return undefined;
      const collaborationId = parseAgentCollaborationId(codexLocalId('collaboration', JSON.stringify([threadId, turnId])));
      if (nodesById.has(collaborationId)) return undefined;
      const createdAt = laterTimestamp(occurredAt, previous.updatedAt);
      const nickname = nicknames.get(threadId);
      const readIdentity = (): Identity => ({
        title: nickname?.() ?? previous.title,
        objective: 'Follow-up Codex task.',
      });
      const node: AgentCollaborationNode = Object.freeze({
        collaborationId,
        rootCollaborationId: previous.parentCollaborationId === undefined ? collaborationId : previous.rootCollaborationId,
        ...(previous.parentCollaborationId === undefined ? {} : { parentCollaborationId: previous.parentCollaborationId }),
        role: previous.role,
        ...readIdentity(),
        status: 'running',
        usage: { kind: 'unavailable' as const },
        createdAt,
        updatedAt: createdAt,
      });
      results.delete(threadId);
      store(threadId, node, readIdentity);
      return node;
    },
    finishTurn(threadId, turnId, occurredAt, status, message) {
      const active = nativeTurns.get(threadId);
      if (active !== undefined && active !== turnId) return undefined;
      nativeTurns.set(threadId, turnId);
      if (!nodesByThread.has(threadId) && !waiting.has(threadId)) {
        earlyEnds.set(threadId, { status: { status }, message, occurredAt });
        return undefined;
      }
      return update({ threadId, occurredAt, status: { status }, progress: message });
    },
    name(threadId, nickname) {
      const title = retainCodexNativeText(nickname, {
        role: 'subagent_name', maxLength: AGENT_COLLABORATION_TITLE_MAX_LENGTH, canonical: true,
      });
      if (title !== undefined && (nicknames.has(threadId) || nicknames.size < WAITING_SPAWN_LIMIT)) nicknames.set(threadId, title);
    },
    result({ threadId, resourceId, artifactId, occurredAt }) {
      if (!results.has(threadId) && results.size >= WAITING_SPAWN_LIMIT) return undefined;
      const produced = results.get(threadId) ?? { artifactIds: new Set(), resourceIds: new Set() };
      results.set(threadId, produced);
      if (produced.resourceIds.size < AGENT_COLLABORATION_RESULT_REFERENCES_MAX_LENGTH) produced.resourceIds.add(resourceId);
      if (artifactId && produced.artifactIds.size < AGENT_COLLABORATION_RESULT_REFERENCES_MAX_LENGTH) produced.artifactIds.add(artifactId);
      return update({ threadId, occurredAt });
    },
    inspect(collaborationId) {
      const node = nodesById.get(collaborationId);
      return node && lastPublishedCodexCollaboration(node);
    },
  });
}
