// ------------------------------------------------------------------------------------------------
//                cutPointRecording.ts - A scripted Codex turn with held text, command output and a subagent at every cut - Dependencies: testing
// ------------------------------------------------------------------------------------------------

import type { CodexAppServerInboundMessage, CodexJsonObject } from '../../src/node/protocol.js';
import type { CodexRecordedTurn } from '../../src/testing/index.js';

const THREAD = 'thread-cut';
const CHILD = 'thread-child-cut';
const TURN = 'turn-cut';
const CHILD_TURN = 'turn-child-cut';

const at = (threadId: string, method: string, fields: CodexJsonObject): CodexAppServerInboundMessage =>
  ({ method, params: { threadId, turnId: threadId === THREAD ? TURN : CHILD_TURN, ...fields } }) as CodexAppServerInboundMessage;
const item = (threadId: string, method: 'item/started' | 'item/completed', fields: CodexJsonObject) => at(threadId, method, { item: fields });
const delta = (threadId: string, method: string, itemId: string, text: string, fields: CodexJsonObject = {}) =>
  at(threadId, method, { itemId, delta: text, ...fields });

const spawn = { type: 'collabAgentToolCall', id: 'collab-cut', tool: 'spawnAgent', senderThreadId: THREAD, prompt: 'Check the fixtures.' };
const failedCommand = { type: 'commandExecution', id: 'command-cut', command: 'pnpm test', cwd: '/workspace/pkg', commandActions: [] };
const childCommand = { type: 'commandExecution', id: 'child-command-cut', command: 'ls', cwd: '/workspace', commandActions: [] };

/**
 * Text whose end looks like the configured key (`sk-synthetic-conf`, `sk-synth`, `h`, `o`) at a cut and then
 * goes on as ordinary words; a command's pieces, then its `aggregatedOutput`, which continues them; a failed
 * command whose completion carries its exit code, directory and duration; a subagent whose command completes
 * and whose second message is still streaming when the parent's turn ends.
 */
export const CUT_POINT_TURN: CodexRecordedTurn = {
  threadId: THREAD,
  turnId: TURN,
  beforeApproval: [
    at(THREAD, 'turn/started', { turn: { id: TURN, items: [], status: 'inProgress' } }),
    item(THREAD, 'item/started', { type: 'agentMessage', id: 'message-cut', text: '', phase: 'commentary' }),
    delta(THREAD, 'item/agentMessage/delta', 'message-cut', 'Use the key '),
    delta(THREAD, 'item/agentMessage/delta', 'message-cut', 'sk-synthetic-conf'),
    delta(THREAD, 'item/agentMessage/delta', 'message-cut', 'etti later. Or sk-synth'),
    item(THREAD, 'item/completed', { type: 'agentMessage', id: 'message-cut', text: 'Use the key sk-synthetic-confetti later. Or sk-synth', phase: 'commentary' }),
    item(THREAD, 'item/started', { ...failedCommand, status: 'inProgress' }),
    delta(THREAD, 'item/commandExecution/outputDelta', 'command-cut', 'PASS a\n'),
    delta(THREAD, 'item/commandExecution/outputDelta', 'command-cut', 'FAIL b\nsk-synth'),
    item(THREAD, 'item/completed', { type: 'commandExecution', id: 'command-cut', status: 'futureStatus', exitCode: 1, durationMs: 1234 }),
    item(THREAD, 'item/completed', {
      ...failedCommand, status: 'failed', exitCode: 1, durationMs: 1234, aggregatedOutput: 'PASS a\nFAIL b\nsk-synthesis failed\n',
    }),
    item(THREAD, 'item/started', { ...spawn, status: 'inProgress', receiverThreadIds: [], agentsStates: {} }),
    { method: 'thread/started', params: { thread: {
      id: CHILD, parentThreadId: THREAD, agentNickname: 'Ida', agentRole: 'worker',
      source: { subAgent: { thread_spawn: { parent_thread_id: THREAD, depth: 1, agent_nickname: 'Ida', agent_role: 'worker' } } },
    } } } as CodexAppServerInboundMessage,
    item(THREAD, 'item/completed', {
      ...spawn, status: 'completed', receiverThreadIds: [CHILD], agentsStates: { [CHILD]: { status: 'running', message: null } },
    }),
    item(CHILD, 'item/started', { type: 'agentMessage', id: 'child-message-cut', text: '', phase: 'commentary' }),
    delta(CHILD, 'item/agentMessage/delta', 'child-message-cut', 'Fixtures in sh'),
    delta(CHILD, 'item/agentMessage/delta', 'child-message-cut', 'ape. h'),
    item(CHILD, 'item/completed', { type: 'agentMessage', id: 'child-message-cut', text: 'Fixtures in shape. h', phase: 'commentary' }),
    item(CHILD, 'item/started', { ...childCommand, status: 'inProgress' }),
    delta(CHILD, 'item/commandExecution/outputDelta', 'child-command-cut', 'a.txt\nb.txt\n'),
    item(CHILD, 'item/completed', { ...childCommand, status: 'completed', exitCode: 0, durationMs: 7, aggregatedOutput: 'a.txt\nb.txt\nc.txt\n' }),
    item(CHILD, 'item/started', { type: 'agentMessage', id: 'child-report-cut', text: '', phase: 'commentary' }),
    delta(CHILD, 'item/agentMessage/delta', 'child-report-cut', 'Three files, each h'),
    item(THREAD, 'item/started', { type: 'reasoning', id: 'reasoning-cut', summary: [], content: [] }),
    delta(THREAD, 'item/reasoning/summaryTextDelta', 'reasoning-cut', 'Waiting on the subagent to', { summaryIndex: 0 }),
    at(THREAD, 'turn/completed', { turn: { id: TURN, items: [], status: 'completed', error: null } }),
  ],
  afterApproval: [],
};
