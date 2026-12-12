import { codexMessageKindDeclared } from '../nativeTolerance.js';
import { CODEX_MESSAGE_BACKLOG_LIMIT } from '../messageBacklog.js';
import { codexRecord, codexString, isCodexAppServerNotification, type CodexAppServerInboundMessage } from '../protocol.js';
import type { CodexSessionThreads } from '../sessionThreads.js';

function childThread(message: CodexAppServerInboundMessage, main: string): string | undefined {
  if (!isCodexAppServerNotification(message) || !codexMessageKindDeclared(message)) return undefined;
  const params = codexRecord(message.params);
  if (message.method === 'serverRequest/resolved') return undefined;
  const thread = codexString(params.threadId) ?? (message.method === 'thread/started' ? codexString(codexRecord(params.thread).id) : undefined);
  return thread === main ? undefined : thread;
}

/** A child awaiting lineage holds its position and every later frame behind it. Only lineage is read ahead. */
export function createCodexTurnArrival(main: string, threads: CodexSessionThreads, unattributed: Set<string>) {
  type Entry = { readonly message: CodexAppServerInboundMessage; readonly thread: string | undefined };
  let held: Entry[] = [];
  const ready = (thread: string | undefined) => thread === undefined || threads.isSubagent(thread) || unattributed.has(thread);
  return {
    push(message: CodexAppServerInboundMessage): boolean {
      held.push({ message, thread: childThread(message, main) });
      if (threads.observe(message).length > 0) {
        // An admitted descendant can establish relationships from frames that are already waiting.
        for (let changed = true; changed;) {
          changed = false;
          for (const entry of held) if (threads.observe(entry.message).length > 0) changed = true;
        }
      }
      return held.length <= CODEX_MESSAGE_BACKLOG_LIMIT;
    },
    *release(ending = false): Iterable<CodexAppServerInboundMessage> {
      if (ending) {
        for (const { thread } of held) if (!ready(thread)) unattributed.add(thread!);
      }
      let index = 0;
      try {
        while (index < held.length && ready(held[index]!.thread)) yield held[index++]!.message;
      } finally {
        if (index > 0) held = held.slice(index);
      }
    },
  };
}
