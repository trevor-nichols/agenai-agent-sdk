// ------------------------------------------------------------------------------------------------
//                sessionThreads.ts - The Codex threads of one session: its main thread and every descendant
// ------------------------------------------------------------------------------------------------

import {
  codexRecord,
  codexString,
  isCodexAppServerNotification,
  type CodexAppServerInboundMessage,
} from './protocol.js';

export interface CodexSessionThreads {
  /** Roots the tree at the session's main thread, which never changes for the session. */
  readonly root: (mainThreadId: string) => void;
  readonly includes: (threadId: string) => boolean;
  /** A thread the main thread spawned, directly or through other subagents. */
  readonly isSubagent: (threadId: string) => boolean;
  /** Admits the threads a session thread spawned and returns the newly admitted thread ids. */
  readonly observe: (message: CodexAppServerInboundMessage) => readonly string[];
}

const CODEX_SESSION_THREAD_LIMIT = 1_024;

function spawnedThreadIds(method: string, params: Readonly<Record<string, unknown>>): Readonly<{
  parentThreadId: string | undefined;
  threadIds: readonly string[];
}> {
  if (method === 'thread/started') {
    const thread = codexRecord(params.thread);
    const threadId = codexString(thread.id);
    const spawn = codexRecord(codexRecord(codexRecord(thread.source).subAgent).thread_spawn);
    return {
      parentThreadId: codexString(thread.parentThreadId) ?? codexString(spawn.parent_thread_id),
      threadIds: threadId === undefined ? [] : [threadId],
    };
  }
  if (method !== 'item/started' && method !== 'item/completed') return { parentThreadId: undefined, threadIds: [] };
  const item = codexRecord(params.item);
  const parentThreadId = codexString(params.threadId);
  if (item.type === 'collabAgentToolCall') {
    const receivers = Array.isArray(item.receiverThreadIds) ? item.receiverThreadIds : [];
    return { parentThreadId, threadIds: receivers.flatMap((id) => codexString(id) ?? []) };
  }
  if (item.type === 'subAgentActivity') {
    const threadId = codexString(item.agentThreadId);
    return { parentThreadId, threadIds: threadId === undefined ? [] : [threadId] };
  }
  return { parentThreadId: undefined, threadIds: [] };
}

/** Membership follows the parent a thread names or the session thread whose collaboration item lists it. */
export function createCodexSessionThreads(mainThreadId?: string): CodexSessionThreads {
  let main: string | undefined;
  const threads = new Set<string>();
  const root = (threadId: string) => {
    if (main === undefined) {
      main = threadId;
      threads.add(threadId);
    } else if (main !== threadId) {
      throw new Error('Codex session main thread changed.');
    }
  };
  if (mainThreadId !== undefined) root(mainThreadId);
  return Object.freeze({
    root,
    includes: (threadId: string) => threads.has(threadId),
    isSubagent: (threadId: string) => threadId !== main && threads.has(threadId),
    observe(message: CodexAppServerInboundMessage) {
      if (!isCodexAppServerNotification(message)) return [];
      const spawned = spawnedThreadIds(message.method, codexRecord(message.params));
      if (spawned.parentThreadId === undefined || !threads.has(spawned.parentThreadId)) return [];
      const admitted = [...new Set(spawned.threadIds)].filter((threadId) => !threads.has(threadId));
      for (const threadId of admitted) {
        if (threads.size >= CODEX_SESSION_THREAD_LIMIT) throw new RangeError('Codex session threads exceed their bound.');
        threads.add(threadId);
      }
      return admitted;
    },
  });
}
