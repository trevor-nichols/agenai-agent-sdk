// ------------------------------------------------------------------------------------------------
//                toolDisplayOnce.test.ts - Stable tool display fields and the D55 request handoff
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentSessionId, parseAgentTurnId } from '@agen-ai/agent-protocol';

import { createClaudeCodeCredentialGuard } from '../src/node/credentials.js';
import { createClaudeCodeDisplayPolicy, withClaudeCodeDisplayPolicy } from '../src/node/displayText.js';
import { createClaudeCodeCollaborationGraph } from '../src/node/mapping/collaboration.js';
import { createClaudeCodeContentMapper } from '../src/node/mapping/content.js';
import { createClaudeCodeSessionState } from '../src/node/session/state.js';
import type { ClaudeCodeRouterContext } from '../src/node/session/router.js';
import { startClaudeCodeTool } from '../src/node/session/toolRouting.js';
import { claudeCodeBackgroundWrite } from '../src/node/session/callerWait.js';
import type { ClaudeCodeTurnState } from '../src/node/session/turn.js';
import { ClaudeCodeTurnOutputs } from '../src/node/turn/publication.js';
import { claudeCodeDeclaredSecret } from '../src/node/credentialVariables.js';
import { editedRecording } from './support/recordings.js';
import { firedTimers, REPLAY_BOUND_MS, replayFixture } from './support/replay.js';

const command = 'echo once-for-this-tool';
const id = 'toolu_fake0001';

test('one display policy call supplies the command start, progress, unknown result and terminal snapshots', { timeout: REPLAY_BOUND_MS }, async () => {
  const fixture = editedRecording('native-turn', (events) => {
    const start = events.find((event) => event.message?.type === 'assistant' && event.message.message.content.some((block: { id?: string }) => block.id === id))!;
    start.message.message.content.find((block: { id?: string }) => block.id === id).input.command = command;
    const position = events.findIndex((event) => event.message?.message?.content?.[0]?.tool_use_id === id);
    const original = events[position]!;
    const unexpected = structuredClone(original);
    unexpected.message.message.content[0].is_error = 'undocumented';
    const progress = { kind: 'message', message: { type: 'tool_progress', tool_use_id: id, elapsed_time_seconds: 2.5,
      session_id: original.message.session_id } };
    events.splice(position, 1, progress, unexpected, original);
  });
  let calls = 0;
  const replay = await replayFixture(fixture, { displayPolicy: (value, context) =>
    context.kind === 'display' && value === command ? `shown by call ${++calls}` : value });
  assert.deepEqual(firedTimers(replay), []);
  assert.deepEqual(replay.errors, []);
  const snapshots = replay.outputs.flatMap((output) => {
    if (output.kind !== 'event') return [];
    const event = output.event;
    if (event.providerRefs?.itemId !== id
      || (event.type !== 'item.started' && event.type !== 'item.updated' && event.type !== 'item.completed')
      || event.payload.itemKind !== 'command_execution') return [];
    return [[event.type, event.payload.details?.commandSummary, event.payload.details?.durationMs]];
  });
  // The streamed call opens before its input arrives and grows with the recorded stream; the assistant frame brings the edited command.
  assert.deepEqual(snapshots[0], ['item.started', undefined, undefined]);
  assert.deepEqual(snapshots.slice(snapshots.findIndex((snapshot) => snapshot[1] === 'shown by call 1')), [
    ['item.updated', 'shown by call 1', undefined],
    ['item.updated', 'shown by call 1', 2500],
    ['item.updated', 'shown by call 1', 2500],
    ['item.completed', 'shown by call 1', 2500],
  ]);
  assert.equal(calls, 1);
});

test('tool start records only display alterations for prompt scope', () => {
  const key = 'FAKE_MS011_COMMAND_DISPLAY_CREDENTIAL';
  const credentialCommand = `echo ${key}`;
  const guard = createClaudeCodeCredentialGuard([claudeCodeDeclaredSecret(key)]);
  const turnId = parseAgentTurnId('display-test');
  const outputs = new ClaudeCodeTurnOutputs(parseAgentSessionId('display-test'), turnId, () => new Date(0));
  const content = createClaudeCodeContentMapper(outputs);
  const turn: ClaudeCodeTurnState = {
    writeOwner: claudeCodeBackgroundWrite,
    turnId, outputs, content, ordinal: 1, promptUuid: 'test', tools: new Map(), children: new Map(),
    structuredOutput: false, interrupted: false, ended: false, dispatched: true, nativeStart: 'prompt', settled: Promise.resolve('result' as const), settle() {},
  };
  const context: ClaudeCodeRouterContext = {
    cwd: '/workspace', state: createClaudeCodeSessionState('display-test', { capabilities: new Set(), models: [], raw: {} }, true),
    graph: createClaudeCodeCollaborationGraph(() => new Date(0)), backgroundCommands: new Map(), planTasks: new Map(), compacted: new Set(), onToolStarted() {},
  };
  const result = (toolId: string, shown: string | undefined) => {
    const policy = createClaudeCodeDisplayPolicy((value) => value === 'echo [REDACTED]' ? shown : value, guard);
    withClaudeCodeDisplayPolicy(policy, () => startClaudeCodeTool(context, turn, { outputs, content, child: false },
      { id: toolId, name: 'Bash', input: { command: credentialCommand } }));
    return turn.tools.get(toolId)?.displayAltered;
  };
  assert.deepEqual(result('tool-omitted', undefined), ['commandSummary', 'title']);
  assert.deepEqual(result('tool-rewritten', 'echo scrubbed'), ['commandSummary']);
  assert.deepEqual(result('tool-credentials-only', 'echo [REDACTED]'), []);
});
