// ------------------------------------------------------------------------------------------------
//                verifiedThread.ts - Match native Codex thread replies to an approved session
// ------------------------------------------------------------------------------------------------

import { safeParseAgentProviderConversationId } from '@agen-ai/agent-protocol';

import { codexRecord, type CodexJsonObject, type CodexJsonValue } from '../protocol.js';
import type { CodexSessionVerification } from '../verification/admission.js';

type ThreadRequest =
  | { readonly method: 'thread/start' }
  | { readonly method: 'thread/read' | 'thread/resume' | 'thread/fork'; readonly threadId: string };

function matchesRequest(thread: CodexJsonObject, request: ThreadRequest): boolean {
  if (!safeParseAgentProviderConversationId(thread.id).success) return false;
  switch (request.method) {
    case 'thread/start': return thread.forkedFromId == null && thread.parentThreadId == null;
    case 'thread/fork': return thread.id !== request.threadId && thread.forkedFromId === request.threadId;
    case 'thread/read':
    case 'thread/resume': return thread.id === request.threadId;
  }
}

/** Opening replies describe both the effective route and the thread. A history read describes only the thread. */
export function assertVerifiedCodexThread(
  verification: CodexSessionVerification, result: CodexJsonValue, cwd: string, request: ThreadRequest,
): void {
  const response = codexRecord(result);
  const thread = codexRecord(response.thread);
  const matchesRoute = (record: CodexJsonObject) => record.modelProvider === 'openai' && record.cwd === cwd;
  if (!matchesRoute(thread) || (request.method !== 'thread/read' && !matchesRoute(response))
    || !matchesRequest(thread, request)) {
    verification.invalidate();
    throw new Error('codex_thread_unverified');
  }
}
