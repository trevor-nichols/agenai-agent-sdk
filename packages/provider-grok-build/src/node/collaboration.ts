// ------------------------------------------------------------------------------------------------
//                collaboration.ts - Native Grok subagents as a canonical collaboration graph
// ------------------------------------------------------------------------------------------------

import { isDeepStrictEqual } from 'node:util';

import {
  AGENT_COLLABORATION_GRAPH_LIMITS,
  AGENT_COLLABORATION_TITLE_MAX_LENGTH,
  parseAgentCollaborationId,
  parseAgentIsoDateTime,
  type AgentCollaborationNode,
  type AgentCollaborationStatus,
  type AgentIsoDateTime,
} from '@agen-ai/agent-protocol';

import { grokBuildLocalId } from './mapperEvent.js';
import { grokBuildReferenceId } from './credentials.js';
import { boundGrokBuildText, containsGrokBuildSensitiveText, displayText, type GrokBuildDisplayField } from './displayText.js';

import { grokBuildSubagentTerminalStatus } from './unknownMessages.js';

// ------------------------------------------------------------------------------------------------
//                Contracts
// ------------------------------------------------------------------------------------------------

export interface GrokBuildCollaborationGraph {
  /** Binds the main Grok session; its subagents are roots and a subagent's subagents are its children. */
  readonly bindMainSession: (sessionId: string) => void;
  /** Returns the nodes a `subagent_*` notification changed, in creation order. */
  readonly observe: (input: {
    readonly update: Readonly<Record<string, unknown>>;
    readonly occurredAt: string;
  }) => readonly AgentCollaborationNode[];
  /** The main session or one of its known subagent sessions. */
  readonly isSessionInTree: (sessionId: string) => boolean;
  readonly inspect: (collaborationId: string) => AgentCollaborationNode | undefined;
}

interface Spawn {
  readonly sessionId: string;
  readonly attemptId?: string;
  readonly parentSessionId: string;
  readonly title: string;
  readonly objective: string;
  readonly occurredAt: string;
}

interface WaitingSpawn extends Spawn {
  updatedAt: string;
  status?: NativeStatus;
  progress?: string;
}

type NativeStatus = Readonly<{ status: AgentCollaborationStatus; detail?: string }>;
type PendingFinish = { readonly occurredAt: string; readonly status: NativeStatus; readonly progress?: string };

const WAITING_SPAWN_LIMIT = 1_024;
const TERMINAL = new Set<AgentCollaborationStatus>(['completed', 'failed', 'canceled']);

// ------------------------------------------------------------------------------------------------
//                Native Vocabulary
// ------------------------------------------------------------------------------------------------

function sessionIdentity(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 && value.length <= 512 ? value : undefined;
}

/** A JSON tuple in every case, so no session id reads as a session and attempt pair. */
function attemptKey(sessionId: string, attemptId?: string): string {
  return JSON.stringify(attemptId === undefined ? [sessionId] : [sessionId, attemptId]);
}

/** A bare session keeps its published identity unless it could read as the tuple of a session and attempt. */
function collaborationIdentity(sessionRef: string, attemptRef: string | undefined): string {
  if (attemptRef !== undefined) return JSON.stringify([sessionRef, attemptRef]);
  return sessionRef.startsWith('[') ? JSON.stringify([sessionRef]) : sessionRef;
}

function memberText(value: unknown, field: GrokBuildDisplayField): string | undefined {
  if (typeof value !== 'string') return undefined;
  const shown = displayText(value, field);
  return containsGrokBuildSensitiveText(value) ? undefined : shown;
}

function count(value: unknown): number | undefined {
  return Number.isSafeInteger(value) && Number(value) >= 0 ? Number(value) : undefined;
}

function plural(value: number, noun: string): string {
  return `${value} ${noun}${value === 1 ? '' : 's'}`;
}

function progressText(update: Readonly<Record<string, unknown>>): string | undefined {
  const turns = count(update.turn_count ?? update.turns);
  const tools = count(update.tool_call_count ?? update.tool_calls);
  const parts = [
    ...(turns === undefined ? [] : [plural(turns, 'turn')]),
    ...(tools === undefined ? [] : [plural(tools, 'tool call')]),
  ];
  return parts.length === 0 ? undefined : parts.join(', ');
}

function outcomeFor(status: AgentCollaborationStatus): AgentCollaborationNode['outcome'] {
  if (status === 'completed') return { kind: 'completed' };
  if (status === 'canceled') return { kind: 'canceled', reason: 'other' };
  if (status === 'failed') {
    return {
      kind: 'failed',
      error: {
        code: 'grok_build_subagent_failed',
        message: 'The Grok subagent reported a failure.',
        category: 'provider',
        recovery: { kind: 'none' },
      },
    };
  }
  return undefined;
}

function laterTimestamp(occurredAt: string, previous: AgentIsoDateTime | undefined): AgentIsoDateTime {
  const observed = Date.parse(occurredAt);
  if (previous === undefined || observed > Date.parse(previous)) return parseAgentIsoDateTime(occurredAt);
  return parseAgentIsoDateTime(new Date(Date.parse(previous) + 1).toISOString());
}

// ------------------------------------------------------------------------------------------------
//                Graph
// ------------------------------------------------------------------------------------------------

/** A reused native child session publishes a new node for each native attempt. */
export function createGrokBuildCollaborationGraph(): GrokBuildCollaborationGraph {
  let mainSessionId: string | null = null;
  const nodes = new Map<string, AgentCollaborationNode>();
  const attemptBySession = new Map<string, string>();
  const attemptsById = new Map<string, string>();
  const waiting = new Map<string, WaitingSpawn>();
  const pendingFinishes = new Map<string, PendingFinish>();

  function update(attempt: string, occurredAt: string, status?: NativeStatus, progress?: string): AgentCollaborationNode | undefined {
    const previous = nodes.get(attempt);
    if (!previous) {
      const spawned = waiting.get(attempt);
      if (!spawned) return undefined;
      spawned.updatedAt = occurredAt;
      if (status && !(spawned.status && TERMINAL.has(spawned.status.status))) spawned.status = status;
      if (progress !== undefined) spawned.progress = progress;
      return undefined;
    }
    const next = TERMINAL.has(previous.status) || !status ? previous.status : status.status;
    const outcome = previous.outcome ?? outcomeFor(next);
    const candidate = {
      ...previous,
      status: next,
      ...(progress === undefined ? {} : { progress }),
      ...(outcome === undefined ? {} : { outcome }),
    };
    if (isDeepStrictEqual(candidate, previous)) return undefined;
    const updatedAt = laterTimestamp(occurredAt, previous.updatedAt);
    const node: AgentCollaborationNode = Object.freeze({
      ...candidate,
      updatedAt,
      ...(TERMINAL.has(next) ? { terminalAt: previous.terminalAt ?? updatedAt } : {}),
    });
    nodes.set(attempt, node);
    return node;
  }

  /** A subagent whose parent subagent has no node yet waits for it; a reported node's parent never changes. */
  function spawn(attempt: string, input: Spawn): readonly AgentCollaborationNode[] {
    if (nodes.has(attempt) || waiting.has(attempt)) return [];
    if (nodes.size + waiting.size >= AGENT_COLLABORATION_GRAPH_LIMITS.maxNodes) return [];
    const root = input.parentSessionId === mainSessionId;
    const parentAttempt = attemptBySession.get(input.parentSessionId);
    const parent = root || parentAttempt === undefined ? undefined : nodes.get(parentAttempt);
    if (!root && !parent) {
      if (waiting.size < WAITING_SPAWN_LIMIT) {
        waiting.set(attempt, { ...input, updatedAt: input.occurredAt });
        attemptBySession.set(input.sessionId, attempt);
      }
      return [];
    }
    const identity = collaborationIdentity(grokBuildReferenceId('session', input.sessionId),
      input.attemptId === undefined ? undefined : grokBuildReferenceId('attempt', input.attemptId));
    const collaborationId = parseAgentCollaborationId(grokBuildLocalId('collaboration', identity));
    const createdAt = parseAgentIsoDateTime(input.occurredAt);
    const node: AgentCollaborationNode = Object.freeze({
      collaborationId,
      rootCollaborationId: parent?.rootCollaborationId ?? collaborationId,
      ...(parent === undefined ? {} : { parentCollaborationId: parent.collaborationId }),
      role: 'delegate',
      title: input.title,
      status: 'running',
      objective: input.objective,
      usage: { kind: 'unavailable' as const },
      createdAt,
      updatedAt: createdAt,
    });
    nodes.set(attempt, node);
    attemptBySession.set(input.sessionId, attempt);
    attemptsById.set(collaborationId, attempt);
    const finish = pendingFinishes.get(attempt) ?? pendingFinishes.get(attemptKey(input.sessionId));
    pendingFinishes.delete(attempt);
    // A finish without an attempt ID, received before any spawn, belongs to the first attempt.
    pendingFinishes.delete(attemptKey(input.sessionId));
    const initial = finish ? update(attempt, finish.occurredAt, finish.status, finish.progress) ?? node : node;
    return [initial, ...release(input.sessionId)];
  }

  function release(parentSessionId: string): readonly AgentCollaborationNode[] {
    const released: AgentCollaborationNode[] = [];
    for (const [attempt, spawned] of [...waiting]) {
      if (spawned.parentSessionId !== parentSessionId) continue;
      waiting.delete(attempt);
      released.push(...spawn(attempt, spawned));
      const updated = update(attempt, spawned.updatedAt, spawned.status, spawned.progress);
      if (updated) released.push(updated);
    }
    return released;
  }

  return Object.freeze<GrokBuildCollaborationGraph>({
    bindMainSession(sessionId) {
      if (mainSessionId !== null && mainSessionId !== sessionId) throw new Error('grok_build_collaboration_session_mismatch');
      mainSessionId = sessionId;
    },
    observe({ update: values, occurredAt }) {
      const sessionId = sessionIdentity(values.child_session_id) ?? sessionIdentity(values.subagent_id);
      if (!sessionId || mainSessionId === null) return [];
      const attemptId = sessionIdentity(values.attempt_id);
      const attempt = attemptId === undefined
        ? attemptBySession.get(sessionId) ?? attemptKey(sessionId) : attemptKey(sessionId, attemptId);
      const changed: AgentCollaborationNode[] = [];
      const record = (node: AgentCollaborationNode | undefined) => {
        if (!node) return;
        const index = changed.findIndex((candidate) => candidate.collaborationId === node.collaborationId);
        if (index >= 0) changed[index] = node;
        else changed.push(node);
      };
      if (values.sessionUpdate === 'subagent_spawned') {
        const description = memberText(values.description, 'collaboration.description');
        for (const node of spawn(attempt, {
          sessionId,
          attemptId,
          parentSessionId: sessionIdentity(values.parent_session_id) ?? mainSessionId,
          title: (description === undefined ? undefined : boundGrokBuildText(description, AGENT_COLLABORATION_TITLE_MAX_LENGTH).trimEnd())
            ?? memberText(values.subagent_type, 'collaboration.type')
            ?? `Grok subagent ${nodes.size + 1}`,
          objective: description ?? 'Delegated Grok task.',
          occurredAt,
        })) record(node);
      } else if (values.sessionUpdate === 'subagent_progress') {
        record(update(attempt, occurredAt, { status: 'running' }, progressText(values)));
      } else if (values.sessionUpdate === 'subagent_finished') {
        const status = { status: grokBuildSubagentTerminalStatus(values.status) };
        const progress = progressText(values);
        if (nodes.has(attempt) || waiting.has(attempt)) record(update(attempt, occurredAt, status, progress));
        else if (pendingFinishes.size < WAITING_SPAWN_LIMIT && !pendingFinishes.has(attempt)) {
          pendingFinishes.set(attempt, { occurredAt, status, progress });
        }
      }
      return changed;
    },
    isSessionInTree: (sessionId) => sessionId === mainSessionId || attemptBySession.has(sessionId),
    inspect(collaborationId) {
      const attempt = attemptsById.get(collaborationId);
      return attempt === undefined ? undefined : nodes.get(attempt);
    },
  });
}
