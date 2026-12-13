// ------------------------------------------------------------------------------------------------
//                messageBacklog.ts - Ordered unread Codex app-server messages
// ------------------------------------------------------------------------------------------------

import type { CodexAppServerInboundMessage } from './protocol.js';

export const CODEX_MESSAGE_BACKLOG_LIMIT = 32_768;

export interface CodexMessageBacklog {
  readonly size: () => number;
  readonly shift: () => CodexAppServerInboundMessage | undefined;
  readonly find: (matches: (message: CodexAppServerInboundMessage) => boolean, skip?: number) => CodexAppServerInboundMessage | undefined;
  readonly unshift: (messages: readonly CodexAppServerInboundMessage[]) => void;
  readonly push: (message: CodexAppServerInboundMessage) => void;
}

export function createCodexMessageBacklog(): CodexMessageBacklog {
  let head = 0;
  let messages: (CodexAppServerInboundMessage | undefined)[] = [];
  const size = () => messages.length - head;
  return Object.freeze<CodexMessageBacklog>({
    size,
    shift() {
      if (head === messages.length) return undefined;
      const message = messages[head];
      messages[head++] = undefined;
      if (head === messages.length || (head >= 1024 && head * 2 >= messages.length)) {
        messages = messages.slice(head);
        head = 0;
      }
      return message;
    },
    find(matches, skip = 0) {
      for (let index = head + skip; index < messages.length; index++) {
        const message = messages[index]!;
        if (matches(message)) return message;
      }
      return undefined;
    },
    unshift(restored) {
      messages = [...restored, ...messages.slice(head)];
      head = 0;
    },
    push(message) {
      messages.push(message);
    },
  });
}
