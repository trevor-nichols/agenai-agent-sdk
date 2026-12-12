// ------------------------------------------------------------------------------------------------
//                collaboration.ts - Claude Code's own subagents as a collaboration tree (D7, D22, D23)
// ------------------------------------------------------------------------------------------------
// Nodes come from task messages, keyed by task and run: a task Claude resumes under a new `run_id` is a
// new run with its own node (a terminal node never changes). Every task type except Claude's background
// commands and MCP tasks is a subagent, so a type a newer release adds keeps its node (D36). A terminal
// `task_updated` is held until Claude's `task_notification` brings the outcome and summary, or until the
// next unrelated frame. A status Claude does not document settles nothing: the node stays open.

import {
  AGENT_COLLABORATION_GRAPH_LIMITS, parseAgentCollaborationId, parseAgentIsoDateTime,
  type AgentCollaborationId, type AgentCollaborationNode, type AgentCollaborationStatus,
} from '@agen-ai/agent-protocol';

import type { ClaudeCodeDraft } from '../credentials.js';
import { displayText, displayTextOr } from '../displayText.js';
import { ClaudeCodeProviderError, claudeCodeError } from '../errors.js';
import { nativeRecord, nativeString, type NativeRecord } from '../sdk/contracts.js';

/** A node with its fitted text, converted when its event is built. */
export type CollaborationNode = ClaudeCodeDraft<AgentCollaborationNode>;

/** Task types Claude documents for work that is not a subagent: background commands and MCP tasks. */
const NOT_SUBAGENTS = new Set(['local_bash', 'mcp_task']);
const RUNNING: Readonly<Record<string, AgentCollaborationStatus>> = Object.freeze({
  pending: 'queued', queued: 'queued', running: 'running', waiting: 'waiting', paused: 'waiting',
});
const TERMINAL = new Set(['completed', 'failed', 'stopped', 'killed', 'cancelled', 'canceled']);

interface TaskRun {
  readonly taskId: string;
  runId: string | undefined;
  readonly toolUseId: string | undefined;
  readonly taskType: string;
  readonly ordinal: number;
  readonly depth: number;
  node: CollaborationNode;
  pendingTerminal?: string;
}

type TerminalListener = (node: CollaborationNode) => void;

export function createClaudeCodeCollaborationGraph(now: () => Date) {
  const active = new Map<AgentCollaborationId, TaskRun>();
  // Recent terminal evidence supports late frames, resumed runs and inspection.
  const recent = new Map<AgentCollaborationId, TaskRun>();
  const listeners = new Map<AgentCollaborationId, Set<TerminalListener>>();
  let ordinal = 0;

  function latest(taskId: string | undefined, runId?: string): TaskRun | undefined {
    if (!taskId) return undefined;
    let found: TaskRun | undefined;
    for (const run of [...active.values(), ...recent.values()]) {
      if (run.taskId === taskId && (runId === undefined || run.runId === runId) && (!found || run.ordinal > found.ordinal)) found = run;
    }
    return found;
  }

  function runFor(message: NativeRecord): TaskRun | undefined {
    const taskId = nativeString(message.task_id);
    const runId = nativeString(message.run_id);
    const newest = latest(taskId);
    if (runId === undefined || newest?.runId === runId) return newest;
    return latest(taskId, runId) ?? (newest?.runId === undefined ? newest : undefined);
  }

  /** Observation times strictly advance per node, as the runtime requires for every change. */
  function advance(previous: string | undefined): ReturnType<typeof parseAgentIsoDateTime> {
    const current = now().getTime();
    const last = previous === undefined ? Number.NEGATIVE_INFINITY : Date.parse(previous);
    return parseAgentIsoDateTime(new Date(current > last ? current : last + 1).toISOString());
  }

  function update(run: TaskRun, patch: Partial<CollaborationNode>): CollaborationNode {
    const at = advance(run.node.updatedAt);
    run.node = Object.freeze({ ...run.node, ...patch, updatedAt: at, ...(patch.terminalAt ? { terminalAt: at } : {}) } as CollaborationNode);
    if (run.node.terminalAt) {
      active.delete(run.node.collaborationId);
      recent.set(run.node.collaborationId, run);
      if (recent.size > AGENT_COLLABORATION_GRAPH_LIMITS.maxNodes) {
        recent.delete(recent.keys().next().value!);
      }
      for (const listener of listeners.get(run.node.collaborationId) ?? []) listener(run.node);
      listeners.delete(run.node.collaborationId);
    }
    return run.node;
  }

  /** `status` is one of Claude's documented terminal statuses (TERMINAL). */
  function terminal(run: TaskRun, status: string, summary: string | undefined): CollaborationNode {
    run.pendingTerminal = undefined;
    const at = parseAgentIsoDateTime(now().toISOString());
    const progress = displayText(summary, 'collaboration.progress');
    const shown = progress ? { progress } : {};
    if (status === 'completed') return update(run, { status: 'completed', outcome: { kind: 'completed' }, terminalAt: at, ...shown });
    if (status === 'failed') {
      return update(run, { status: 'failed', terminalAt: at, ...shown,
        outcome: { kind: 'failed', error: claudeCodeError('claude_code_subagent_failed', 'Claude Code reported that the subagent failed.') } });
    }
    return update(run, { status: 'canceled', outcome: { kind: 'canceled', reason: 'other' }, terminalAt: at, ...shown });
  }

  function start(message: NativeRecord, taskId: string, taskType: string, previous: TaskRun | undefined): CollaborationNode {
    const { maxActiveNodes, maxChildrenPerNode, maxDepth } = AGENT_COLLABORATION_GRAPH_LIMITS;
    const parent = latest(nativeString(message.parent_task_id));
    const depth = (parent?.depth ?? 0) + 1;
    const children = parent ? [...active.values()].filter((run) => run.node.parentCollaborationId === parent.node.collaborationId).length : 0;
    if (active.size >= maxActiveNodes || children >= maxChildrenPerNode || depth > maxDepth) {
      throw new ClaudeCodeProviderError('claude_code_collaboration_capacity_exceeded', 'Claude Code subagent observations exceeded the collaboration limits.');
    }
    if (parent?.node.terminalAt) {
      throw new ClaudeCodeProviderError('claude_code_collaboration_parent_settled', 'Claude Code reported a subagent under a finished parent run.');
    }
    const toolUseId = nativeString(message.tool_use_id) ?? previous?.toolUseId;
    const runId = nativeString(message.run_id);
    ordinal += 1;
    const runKey = runId === undefined ? `observed:${ordinal}` : `run:${runId}`;
    // A run started again after it settled is a separate node (repeats.ts), under an id of its own.
    const first = `claude-task:${taskId}:${runKey}`;
    const collaborationId = parseAgentCollaborationId([...active.keys(), ...recent.keys()].some((id) => id === first) ? `${first}:start:${ordinal}` : first);
    const at = parseAgentIsoDateTime(now().toISOString());
    const description = displayText(nativeString(message.description), 'collaboration.progress');
    const node: CollaborationNode = Object.freeze({
      collaborationId,
      rootCollaborationId: parent?.node.rootCollaborationId ?? collaborationId,
      ...(parent ? { parentCollaborationId: parent.node.collaborationId } : {}),
      role: 'delegate',
      title: displayTextOr(nativeString(message.subagent_type) ?? nativeString(message.description) ?? taskType, 'collaboration.title', 'Claude Code subagent'),
      status: 'running',
      objective: displayTextOr(nativeString(message.prompt) ?? nativeString(message.description), 'collaboration.objective', 'Claude Code subagent task'),
      ...(description ? { progress: description } : {}),
      usage: { kind: 'unavailable' as const },
      createdAt: at,
      updatedAt: at,
    });
    active.set(collaborationId, { taskId, runId, toolUseId, taskType, ordinal, depth, node });
    return node;
  }

  return Object.freeze({
    /** The node a task message changes, or undefined (background commands, MCP tasks, nothing new). */
    task(message: NativeRecord): CollaborationNode | undefined {
      const taskId = nativeString(message.task_id);
      if (!taskId) return undefined;
      const run = runFor(message);
      switch (message.subtype) {
        case 'task_started': {
          const previous = latest(taskId);
          const taskType = nativeString(message.task_type) ?? previous?.taskType ?? 'unknown';
          if (NOT_SUBAGENTS.has(taskType)) return undefined;
          const runId = nativeString(message.run_id);
          if (run && !run.node.terminalAt) {
            run.runId ??= runId;
            return update(run, { status: 'running' });
          }
          return start(message, taskId, taskType, previous);
        }
        case 'task_progress': {
          if (!run || run.node.terminalAt) return undefined;
          const progress = displayText(nativeString(message.description), 'collaboration.progress');
          return progress ? update(run, { progress, status: 'running' }) : undefined;
        }
        case 'task_updated': {
          if (!run || run.node.terminalAt) return undefined;
          const status = nativeString(nativeRecord(message.patch).status);
          if (status !== undefined && TERMINAL.has(status)) { run.pendingTerminal = status; return undefined; }
          const running = status === undefined ? undefined : RUNNING[status];
          return running && running !== run.node.status ? update(run, { status: running }) : undefined;
        }
        case 'task_notification': {
          if (!run || run.node.terminalAt) return undefined;
          const status = nativeString(message.status);
          const known = status !== undefined && TERMINAL.has(status) ? status : run.pendingTerminal;
          if (known !== undefined) return terminal(run, known, nativeString(message.summary));
          // An unknown status settles nothing: the node stays open, and its summary still reaches the application.
          const progress = displayText(nativeString(message.summary), 'collaboration.progress');
          return progress ? update(run, { progress }) : undefined;
        }
        default:
          return undefined;
      }
    },
    /** Terminal updates still held: settled now, unless `message` is the notification that brings them. */
    settlePending(message: NativeRecord): readonly CollaborationNode[] {
      const settled: CollaborationNode[] = [];
      const bringing = message.subtype === 'task_notification' ? runFor(message) : undefined;
      for (const run of active.values()) {
        if (run.pendingTerminal !== undefined && run !== bringing) settled.push(terminal(run, run.pendingTerminal, undefined));
      }
      return settled;
    },
    /** Resolves with the node once Claude reports it terminal (from ingress, whether or not a turn runs). */
    terminalNode(id: AgentCollaborationId, signal: AbortSignal): Promise<CollaborationNode | undefined> {
      const found = active.get(id) ?? recent.get(id);
      if (!found || found.node.terminalAt) return Promise.resolve(found?.node);
      if (signal.aborted) return Promise.resolve(undefined);
      return new Promise((resolve) => {
        const waiting = listeners.get(id) ?? new Set<TerminalListener>();
        const onAbort = () => {
          waiting.delete(listener);
          if (waiting.size === 0) listeners.delete(id);
          resolve(undefined);
        };
        const listener: TerminalListener = (node) => {
          signal.removeEventListener('abort', onAbort);
          resolve(node);
        };
        listeners.set(id, waiting.add(listener));
        signal.addEventListener('abort', onAbort, { once: true });
      });
    },
    taskForToolUse: (toolUseId: string) => [...active.values(), ...recent.values()].find((run) => run.toolUseId === toolUseId)?.taskId,
    find(collaborationId: AgentCollaborationId): Readonly<{ taskId: string; node: CollaborationNode }> | undefined {
      const found = active.get(collaborationId) ?? recent.get(collaborationId);
      return found && { taskId: found.taskId, node: found.node };
    },
    agentToolUse: (taskId: string) => latest(taskId)?.toolUseId,
  });
}

export type ClaudeCodeCollaborationGraph = ReturnType<typeof createClaudeCodeCollaborationGraph>;
