// ------------------------------------------------------------------------------------------------
//                turnConnectionTraffic.ts - Codex notifications whose thread or turn id may be null, as 0.167.2 sends them - Dependencies: protocol
// ------------------------------------------------------------------------------------------------

import type { CodexAppServerInboundMessage } from '../../src/node/protocol.js';

export const CONNECTION_WARNING = 'Codex could not refresh the model catalog.';

const hookRun = (status: 'running' | 'completed') => ({
  id: 'hook-run-session', eventName: 'sessionStart', displayOrder: 0, entries: [], executionMode: 'sync', handlerType: 'command',
  scope: 'thread', sourcePath: '/workspace/.codex/hooks.json', startedAt: 1_789_000_000,
  ...(status === 'completed' ? { status, completedAt: 1_789_000_001, durationMs: 1_000 } : { status }),
});

/**
 * Every notification whose schema lets Codex send a null thread or turn id, with that id null; those that
 * must name a thread name `threadId`. Every operation publishes `warning` and the MCP server's failed start and sign-in.
 */
export function codexNullableIdNotifications(threadId: string): readonly CodexAppServerInboundMessage[] {
  return [
    { method: 'warning', params: { threadId: null, message: CONNECTION_WARNING } },
    { method: 'mcpServer/startupStatus/updated', params: {
      name: 'tickets', status: 'failed', threadId: null, error: 'The tickets server needs a new sign-in.', failureReason: 'reauthenticationRequired' } },
    { method: 'mcpServer/oauthLogin/completed', params: {
      name: 'tickets', success: false, threadId: null, loginId: null, error: 'The sign-in was canceled.' } },
    { method: 'hook/started', params: { threadId, turnId: null, run: hookRun('running') } },
    { method: 'hook/completed', params: { threadId, turnId: null, run: hookRun('completed') } },
    { method: 'thread/goal/updated', params: { threadId, turnId: null, goal: {
      threadId, objective: 'Ship the parser.', status: 'active', createdAt: 1_789_000_000, updatedAt: 1_789_000_001,
      timeUsedSeconds: 1, tokensUsed: 120, tokenBudget: null } } },
  ];
}
