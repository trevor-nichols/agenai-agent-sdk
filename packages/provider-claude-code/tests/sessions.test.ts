// ------------------------------------------------------------------------------------------------
//                sessions.test.ts - Subagents, steering, resume, fork, output, images and failures
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';

import { parseAgentSessionId, parseAgentTurnId, type AgentCollaborationNode } from '@agen-ai/agent-protocol';
import { requireAgentCleanupComplete } from '@agen-ai/agent-runtime';
import { loadClaudeCodeFixture, type ClaudeCodeSdkFixture } from '@agen-ai/provider-claude-code/testing';

import { approve, openTestInstance, openTestSession, runTestTurn, sessionConfiguration } from './support/harness.js';
import { INITIALIZE, openRealPeer } from './support/realPeer.js';

const completedKinds = (events: readonly { type: string; payload: unknown }[]) => events
  .filter((event) => event.type === 'item.completed').map((event) => (event.payload as { itemKind: string }).itemKind);

for (const direct of [true, false]) test(`successful session close and disposal compose with the runtime cleanup helper, raw=${direct}`, async (t) => {
  const peer = await openRealPeer(t, { responses: { initialize: [INITIALIZE] }, steps: [] }, {}, direct);
  const session = await peer.session();
  const closed = await session.close({ reason: 'idle' });
  const disposed = await peer.instance.dispose();
  const completed = direct ? { cleanup: 'completed' } : undefined;
  assert.deepEqual([closed, disposed], [completed, completed]);
  requireAgentCleanupComplete(closed);
  requireAgentCleanupComplete(disposed);
});

test('native subagents form a tree, their prompts are attributed, and late updates arrive next turn', { timeout: 20_000 }, async (t) => {
  const { instance, directory } = await openTestInstance(t, ['subagents']);
  const { session } = await openTestSession(instance, directory);
  const first = await runTestTurn(session as never, 'Review with subagents.', approve('allow-once'));
  const nodes = first.events.filter((event) => event.type === 'collaboration.updated').map((event) => (event.payload as { node: AgentCollaborationNode }).node);
  const titles = [...new Set(nodes.map((node) => node.title))];
  assert.deepEqual(titles.sort(), ['general-purpose', 'reviewer']);
  assert.ok(completedKinds(first.events).includes('collaboration_tool_call'));
  assert.equal(first.requests.length, 1);
  const subject = first.requests[0]!.requestKind === 'approval' ? first.requests[0]!.subject : undefined;
  assert.ok(subject && 'itemId' in subject);
  const second = await runTestTurn(session as never, 'Did it finish?', approve('allow-once'), 'turn-2');
  const late = second.events.filter((event) => event.type === 'collaboration.updated').map((event) => (event.payload as { node: AgentCollaborationNode }).node);
  const nested = late.find((node) => node.title === 'fixture-3b73900b');
  assert.ok(nested?.parentCollaborationId, 'the subagent the reviewer delegated to is a child node');
  assert.ok(late.some((node) => node.status === 'completed'));
  await session.close({ reason: 'shutdown' });
});

test('steering is delivered only when the running turn consumed it', { timeout: 20_000 }, async (t) => {
  const recorded = loadClaudeCodeFixture('steering');
  const fixture = { ...recorded, events: [...recorded.events.slice(0, 2), ...recorded.events.slice(52)] } as ClaudeCodeSdkFixture;
  const { instance, directory, sdk } = await openTestInstance(t, [fixture]);
  const { session } = await openTestSession(instance, directory);
  let receipt: unknown;
  const turn = await runTestTurn(session as never, 'Run the second sleep.', (request) => {
    setTimeout(() => {
      if (session.steering.kind !== 'supported') return;
      void Promise.resolve(session.steering.steerTurn({ turnId: parseAgentTurnId('turn-1'), parts: [{ type: 'text', text: 'Add papaya.' }] }))
        .then((result) => { receipt = result; });
    }, 5);
    return approve('allow-once')(request);
  });
  assert.equal((turn.events.at(-1)!.payload as { outcome: string }).outcome, 'completed');
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(receipt, { status: 'delivered' });
  assert.equal(sdk.received.userMessages.length, 2);
  assert.equal((sdk.received.userMessages[1] as { priority?: unknown }).priority, undefined);
  await session.close({ reason: 'shutdown' });
});

test('steering the turn never consumed is withdrawn with Claude\'s cancel and is not delivered', { timeout: 20_000 }, async (t) => {
  const recorded = loadClaudeCodeFixture('steering');
  const steer = '00000000-0000-4000-8000-000000000074';
  // Only queue admission remains: no `started` or `completed` frame, and the result does not list the input.
  const events = [...recorded.events.slice(0, 2), ...recorded.events.slice(52)].flatMap((event) => {
    const message = event.message as { type?: string; command_uuid?: string; state?: string; user_message_uuids?: string[] } | undefined;
    if (message?.type === 'command_lifecycle' && message.command_uuid === steer && message.state !== 'queued') return [];
    if (message?.type === 'result') {
      return [{ ...event, message: { ...message, user_message_uuids: message.user_message_uuids?.filter((uuid) => uuid !== steer) } }];
    }
    return [event];
  });
  const { instance, directory, sdk } = await openTestInstance(t, [{ ...recorded, events } as ClaudeCodeSdkFixture]);
  const { session } = await openTestSession(instance, directory);
  let receipt: unknown;
  const turn = await runTestTurn(session as never, 'Run the second sleep.', (request) => {
    setTimeout(() => {
      if (session.steering.kind !== 'supported') return;
      void Promise.resolve(session.steering.steerTurn({ turnId: parseAgentTurnId('turn-1'), parts: [{ type: 'text', text: 'Add papaya.' }] }))
        .then((result) => { receipt = result; });
    }, 5);
    return approve('allow-once')(request);
  });
  assert.equal((turn.events.at(-1)!.payload as { outcome: string }).outcome, 'completed');
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal((receipt as { status: string }).status, 'rejected');
  assert.equal((receipt as { error: { code: string } }).error.code, 'claude_code_steering_not_consumed');
  assert.ok(sdk.received.controls.some((control) => control.action === 'cancelAsyncMessage'));
  await session.close({ reason: 'shutdown' });
});

test('resume and Claude\'s own fork reopen the recorded session through its anchor', { timeout: 20_000 }, async (t) => {
  const { instance, directory, sdk } = await openTestInstance(t, ['compact-resume-fork', 'compact-resume-fork-resume', 'compact-resume-fork-fork']);
  const created = await openTestSession(instance, directory);
  const first = await runTestTurn(created.session as never, 'Remember kiwi.', () => undefined);
  const anchor = (first.events.at(-1)!.providerRefs as { historyAnchor?: string } | undefined)?.historyAnchor;
  assert.match(anchor ?? '', /^claude-fork-v2:[0-9a-f-]{36}:[0-9a-f-]{36}$/u);
  await created.session.close({ reason: 'shutdown' });
  assert.equal(instance.adapter.resumption.kind, 'supported');
  if (instance.adapter.resumption.kind !== 'supported' || instance.adapter.branching.kind !== 'through_turn') return;
  const resumed = await instance.adapter.resumption.resumeSession({
    sessionId: parseAgentSessionId('claude-session-2'), workingDirectory: directory, configuration: sessionConfiguration,
    binding: created.binding as never,
  });
  const usage = await runTestTurn(resumed as never, 'Which word?', () => undefined, 'turn-2');
  const snapshot = usage.events.find((event) => event.type === 'usage.observed')!.payload as { measurement: { origin?: { kind: string } } };
  assert.equal(snapshot.measurement.origin?.kind, 'historical');
  await resumed.close({ reason: 'shutdown' });
  const branched = await instance.adapter.branching.branchSession({
    sessionId: parseAgentSessionId('claude-session-3'), workingDirectory: directory, configuration: sessionConfiguration,
    source: { sessionId: parseAgentSessionId('claude-session-1'), binding: created.binding as never,
      throughTurn: { turnId: parseAgentTurnId('turn-1'), historyAnchor: anchor as never } },
    onBindingCreated: () => undefined,
  });
  await runTestTurn(branched as never, 'Repeat it.', () => undefined, 'turn-3');
  const fork = sdk.received.options[2]!;
  assert.equal(fork.forkSession, true);
  const [, conversation, message] = /^claude-fork-v2:([0-9a-f-]{36}):([0-9a-f-]{36})$/u.exec(anchor!)!;
  assert.equal(conversation, (created.binding as { conversationId: string }).conversationId);
  assert.equal(fork.resume, conversation);
  assert.equal(fork.resumeSessionAt, message);
  assert.notEqual(fork.sessionId, fork.resume);
  await branched.close({ reason: 'shutdown' });
});

test('structured output arrives as the turn\'s JSON object', { timeout: 20_000 }, async (t) => {
  const { instance, directory, sdk } = await openTestInstance(t, ['structured-output']);
  const session = await instance.adapter.createSession({
    sessionId: parseAgentSessionId('claude-structured'), workingDirectory: directory, configuration: sessionConfiguration,
    output: { kind: 'json_schema', schema: { type: 'object', properties: { capital: { type: 'string' } }, required: ['capital'], additionalProperties: false } as never },
    onBindingCreated: () => undefined,
  });
  const turn = await runTestTurn(session as never, 'Capital of France?', () => undefined);
  const completed = turn.events.at(-1)!.payload as { structuredOutput: { kind: string; value?: unknown } };
  assert.deepEqual(completed.structuredOutput, { kind: 'json', value: { capital: 'Paris' } });
  assert.deepEqual((sdk.received.options[0]!.outputFormat as { type: string }).type, 'json_schema');
  await session.close({ reason: 'shutdown' });
});

test('a local PNG reaches Claude as an Anthropic base64 image block', { timeout: 20_000 }, async (t) => {
  const { instance, directory, sdk } = await openTestInstance(t, ['image-turn']);
  const png = await readFile(new URL('../scripts/spike/red.png', import.meta.url));
  const path = join(directory, 'red.png');
  await writeFile(path, png);
  const { session } = await openTestSession(instance, directory);
  const execution = session.startTurn({
    turnId: parseAgentTurnId('turn-1'), interactionMode: 'default', parts: [
      { type: 'text', text: 'What color?' },
      { type: 'image', source: { type: 'local_file', path, sha256: createHash('sha256').update(png).digest('hex'),
        mediaType: 'image/png', byteSize: png.byteLength, widthPixels: 16, heightPixels: 16 } },
    ],
  });
  for await (const output of execution.outputs) void output;
  const content = (sdk.received.userMessages[0] as { message: { content: { type: string; source?: { data: string } }[] } }).message.content;
  assert.deepEqual(content.map((part) => part.type), ['text', 'image']);
  assert.equal(content[1]!.source!.data, png.toString('base64'));
  await session.close({ reason: 'shutdown' });
});

test('a killed Claude Code fails only its turn, with one content-free diagnostic', { timeout: 20_000 }, async (t) => {
  const { instance, directory, diagnostics } = await openTestInstance(t, ['crash']);
  const { session } = await openTestSession(instance, directory);
  const turn = await runTestTurn(session as never, 'Reply ok.', () => undefined);
  const completed = turn.events.at(-1)!.payload as { outcome: string; error: { code: string } };
  assert.equal(completed.outcome, 'failed');
  assert.equal(completed.error.code, 'claude_code_process_exited');
  const exits = diagnostics.filter((entry) => (entry as { reasonCode: string }).reasonCode === 'claude_code_process_exited');
  assert.equal(exits.length, 1);
  assert.equal((exits[0] as { signal: string }).signal, 'SIGKILL');
  assert.equal(JSON.stringify(exits[0]).includes('terminated'), false);
  await session.close({ reason: 'shutdown' });
});

test('a plan turn sets Claude\'s plan mode and restores the previous mode when the turn ends', { timeout: 20_000 }, async (t) => {
  const recorded = loadClaudeCodeFixture('native-turn');
  // Claude starts in `default` and reports `plan` once the provider has set it for this turn.
  const init = recorded.events.find((event) => (event.message as { subtype?: string } | undefined)?.subtype === 'init')!.message as Record<string, unknown>;
  const startup = { kind: 'client_result', action: 'initializationResult', result: { commands: [], agents: [], output_style: 'default',
    available_output_styles: ['default'], models: [], account: {}, claude_code_version: init.claude_code_version,
    current_permission_mode: 'default', capabilities: init.capabilities } };
  // Its init names plan mode, as Claude's init does once the provider has set it; its report of a change Claude made itself is left out.
  const events = [startup, ...recorded.events.flatMap((event) => {
    const message = event.message as { type?: string; subtype?: string; permissionMode?: string } | undefined;
    if (message?.type === 'system' && message.subtype === 'status' && message.permissionMode) return [];
    return message?.type === 'system' && message.permissionMode ? [{ ...event, message: { ...message, permissionMode: 'plan' } }] : [event];
  })];
  const { instance, directory, sdk } = await openTestInstance(t, [{ ...recorded, events } as ClaudeCodeSdkFixture]);
  const { session } = await openTestSession(instance, directory);
  const turn = await runTestTurn(session as never, 'Plan it.', approve('allow-once'), 'turn-1', 'plan');
  assert.equal((turn.events.at(-1)!.payload as { outcome: string }).outcome, 'completed');
  const modes = sdk.received.controls.filter((control) => control.action === 'setPermissionMode').map((control) => control.args[0]);
  assert.deepEqual(modes, ['plan', 'default']);
  await session.close({ reason: 'shutdown' });
});

test('a crash in the middle of a message completes its open item as failed before the turn ends', { timeout: 20_000 }, async (t) => {
  const recorded = loadClaudeCodeFixture('crash');
  // Claude Code dies after the block's text and before it closes the block or sends the message.
  const events = recorded.events.filter((event) => {
    const message = event.message as { type?: string; event?: { type?: string } } | undefined;
    return message?.type !== 'assistant' && message?.event?.type !== 'content_block_stop';
  });
  const { instance, directory } = await openTestInstance(t, [{ ...recorded, events } as ClaudeCodeSdkFixture]);
  const { session } = await openTestSession(instance, directory);
  const turn = await runTestTurn(session as never, 'Reply ok.', () => undefined);
  const started = turn.events.filter((event) => event.type === 'item.started').map((event) => (event.payload as { itemId: string }).itemId);
  const completed = new Map(turn.events.filter((event) => event.type === 'item.completed')
    .map((event) => [(event.payload as { itemId: string }).itemId, (event.payload as { status: string }).status]));
  assert.ok(started.every((itemId) => completed.has(itemId)), 'every started item completes');
  assert.equal(completed.get(started.at(-1)!), 'failed');
  assert.equal((turn.events.at(-1)!.payload as { outcome: string }).outcome, 'failed');
  await session.close({ reason: 'shutdown' });
});

test('an invalid API key fails the turn as an authentication failure', { timeout: 20_000 }, async (t) => {
  const { instance, directory } = await openTestInstance(t, ['invalid-key']);
  const { session } = await openTestSession(instance, directory);
  const turn = await runTestTurn(session as never, 'Reply ok.', () => undefined);
  const completed = turn.events.at(-1)!.payload as { outcome: string; error: { category: string } };
  assert.equal(completed.outcome, 'failed');
  assert.equal(completed.error.category, 'authentication');
  await session.close({ reason: 'shutdown' });
});

test('/compact produces a manual context_compaction item with Claude\'s token counts', { timeout: 20_000 }, async (t) => {
  const { instance, directory } = await openTestInstance(t, ['compact-resume-fork-compact']);
  const { session } = await openTestSession(instance, directory);
  const turn = await runTestTurn(session as never, '/compact', () => undefined);
  const item = turn.events.find((event) => event.type === 'item.completed' && (event.payload as { itemKind: string }).itemKind === 'context_compaction');
  const details = (item!.payload as { details: { trigger: string; beforeTokens: number; afterTokens: number } }).details;
  assert.equal(details.trigger, 'manual');
  assert.ok(details.beforeTokens > details.afterTokens);
  await session.close({ reason: 'shutdown' });
});
