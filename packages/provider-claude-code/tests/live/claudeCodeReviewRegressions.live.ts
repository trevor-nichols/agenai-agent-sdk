// ------------------------------------------------------------------------------------------------
//                claudeCodeReviewRegressions.live.ts - Paid live reproductions of the first review's findings
// ------------------------------------------------------------------------------------------------
// AGEN_AI_LIVE_SMOKE=1 opts in; `pnpm test:live` loads the home guard first. API-key route only, in a
// throwaway HOME, CLAUDE_CONFIG_DIR and workspace, on haiku with short prompts. The sessions select
// Claude's own `bypassPermissions` mode so background work never waits on a prompt between turns.

import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import {
  AGENT_PROTOCOL_TEXT_MAX_LENGTH, parseAgentConfigurationRevisionId, parseAgentInstanceId, parseAgentSessionId, parseAgentTurnId,
  type AgentCollaborationNode, type AgentEvent,
} from '@agen-ai/agent-protocol';
import { createAgentProviderRegistry, type AgentCleanupOutcome, type MaybePromise } from '@agen-ai/agent-runtime';
import { CLAUDE_CODE_PROVIDER_DESCRIPTION } from '@agen-ai/provider-claude-code';
import { createClaudeCodeProviderDriver } from '@agen-ai/provider-claude-code/node';
import { readLiveSmokeSettings } from '@agen-ai/provider-kit/testing';

import { assertLiveDependentOptions } from '../support/liveDependentOptions.js';

const settings = readLiveSmokeSettings('claude_code', { apiKeyVariables: CLAUDE_CODE_PROVIDER_DESCRIPTION.authentication.apiKey });
const live = settings.enabled && (settings.credentials === 'both' || settings.credentials === 'api-key') && !!process.env.ANTHROPIC_API_KEY;
const skip = live ? false : 'Set AGEN_AI_LIVE_SMOKE=1 with ANTHROPIC_API_KEY for the API-key route.';

type Session = Awaited<ReturnType<typeof open>>['session'];

async function open(t: TestContext, name: string) {
  assert.notEqual(process.env.HOME, userInfo().homedir, 'the API-key route runs under the home guard: pnpm test:live');
  const workspace = await realpath(await mkdtemp(join(tmpdir(), 'agen-ai-claude-review-')));
  const home = await realpath(await mkdtemp(join(tmpdir(), 'agen-ai-claude-review-home-')));
  // One hook, in order: Claude Code has ended before its home and workspace are removed.
  const cleanup: (() => MaybePromise<AgentCleanupOutcome | void>)[] = [];
  t.after(async () => {
    const receipts = [];
    for (const step of cleanup.reverse()) receipts.push(await step());
    await rm(workspace, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
    assert.ok(receipts.every((receipt) => receipt === undefined), 'Claude Code cleanup completed.');
  });
  const inherited = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] =>
    typeof entry[1] === 'string' && entry[0] !== 'ANTHROPIC_API_KEY'));
  const driver = createClaudeCodeProviderDriver({ credentials: { apiKey: process.env.ANTHROPIC_API_KEY! },
    env: { ...inherited, HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude') },
    ...(settings.enabled && settings.binaryPath ? { pathToClaudeCodeExecutable: settings.binaryPath } : {}), clientApp: 'agen-ai-live-review/0' });
  const definition = { providerKey: driver.providerKey, instanceId: parseAgentInstanceId(`claude-review-${name}`), driverConfiguration: {} };
  const registry = await createAgentProviderRegistry({ drivers: [driver], definitions: [definition] });
  cleanup.push(() => registry.dispose());
  const instance = registry.requireInstance(definition.instanceId);
  // The route the provider reports, by its method's name alone.
  const readiness = await instance.checkReadiness();
  const method = (readiness.diagnostics.data as { authentication?: { method?: string } }).authentication?.method;
  t.diagnostic(`authentication method: ${method ?? 'none reported'}`);
  // Bypass is selected at opening: Claude accepts it only in a session launched with its companion flag.
  const catalog = await instance.configuration!.listConfiguration();
  assertLiveDependentOptions(t, catalog);
  const pick = (key: string, optionId: string) => {
    const field = catalog.fields.find((candidate) => candidate.key === key)!;
    assert.ok(field.fieldKind === 'single_select' && field.options.some((option) => option.optionId === optionId), `${key} offers ${optionId}`);
    return { key, fieldRevision: field.revision, value: { fieldKind: 'single_select' as const, optionId } };
  };
  let binding: { conversationId?: string } | undefined;
  const session = await instance.adapter.createSession({
    sessionId: parseAgentSessionId(`claude-review-${name}`), workingDirectory: workspace,
    configuration: { kind: 'selected', revision: parseAgentConfigurationRevisionId('review-1'), catalogRevision: catalog.revision,
      selections: [pick('model', settings.enabled && settings.model ? settings.model : 'haiku'), pick('permission_mode', 'bypassPermissions')] },
    onBindingCreated: (created) => { binding = created as never; },
  });
  cleanup.push(() => session.close({ reason: 'shutdown' }));
  return { session, workspace, binding: () => binding };
}

async function turn(session: Session, turnId: string, text: string): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  const execution = session.startTurn({ turnId: parseAgentTurnId(turnId), interactionMode: 'default', parts: [{ type: 'text', text }] });
  for await (const output of execution.outputs) if (output.kind === 'event') events.push(output.event);
  return events;
}

const outcome = (events: readonly AgentEvent[]) => (events.at(-1)!.payload as { outcome: string }).outcome;

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

test('live: closing a session ends a background command Claude Code started', { skip, timeout: 300_000 }, async (t) => {
  const { session, workspace } = await open(t, 'close');
  const events = await turn(session, 'close-1', [
    'Use the Bash tool with run_in_background set to true to run exactly this command:',
    "sh -c 'echo $$ > bg.pid; exec sleep 600'",
    'Then reply with the word started.',
  ].join('\n'));
  assert.equal(outcome(events), 'completed');
  let pid: number | undefined;
  for (let attempt = 0; attempt < 50 && pid === undefined; attempt += 1) {
    pid = Number((await readFile(join(workspace, 'bg.pid'), 'utf8').catch(() => '')).trim()) || undefined;
    if (pid === undefined) await delay(200);
  }
  assert.ok(pid !== undefined && alive(pid), 'the background command runs');
  assert.ok(await session.close({ reason: 'shutdown' }) === undefined, 'Claude Code session cleanup completed.');
  assert.equal(alive(pid), false, 'a close that resolved has ended the background command');
});

test('live: a long Bash output is chunked within the protocol limit, never failing the turn', { skip, timeout: 300_000 }, async (t) => {
  const { session } = await open(t, 'output');
  const events = await turn(session, 'output-1', 'Run exactly `seq 1 3000` with the Bash tool, then reply with the word done.');
  assert.equal(outcome(events), 'completed');
  const chunks = events.filter((event) => event.type === 'content.delta' && (event.payload as { streamKind: string }).streamKind === 'command_output')
    .map((event) => (event.payload as { delta: string }).delta);
  assert.ok(chunks.length > 1, `${chunks.length} chunks`);
  assert.ok(chunks.every((chunk) => chunk.length <= AGENT_PROTOCOL_TEXT_MAX_LENGTH));
  assert.ok(chunks.join('').includes('\n2999\n3000'));
  assert.ok(await session.close({ reason: 'shutdown' }) === undefined, 'Claude Code session cleanup completed.');
});

test('live: a background subagent stopped after its turn ended is confirmed canceled', { skip, timeout: 300_000 }, async (t) => {
  const { session } = await open(t, 'stop');
  const events = await turn(session, 'stop-1', [
    'Use the Agent tool with run_in_background set to true and subagent_type general-purpose, with this prompt:',
    '"Run `sleep 90` with the Bash tool, then reply ok."',
    'Do not wait for it. Reply with the word launched.',
  ].join('\n'));
  assert.equal(outcome(events), 'completed');
  const running = events.filter((event) => event.type === 'collaboration.updated')
    .map((event) => (event.payload as { node: AgentCollaborationNode }).node).filter((node) => !node.terminalAt).at(-1);
  assert.ok(running, 'a running subagent node');
  if (session.collaboration.kind !== 'supported') return assert.fail('collaboration is supported');
  const stopped = await session.collaboration.controlCollaboration({ control: { action: 'stop', collaborationId: running.collaborationId, reason: 'user_requested' } });
  assert.equal(stopped.status, 'canceled');
  assert.ok(await session.close({ reason: 'shutdown' }) === undefined, 'Claude Code session cleanup completed.');
});

test('live: after /clear the next turn names Claude\'s new conversation and anchors to it', { skip, timeout: 300_000 }, async (t) => {
  const { session, binding } = await open(t, 'clear');
  assert.equal(outcome(await turn(session, 'clear-1', 'Reply with the single word one.')), 'completed');
  await turn(session, 'clear-2', '/clear');
  const after = await turn(session, 'clear-3', 'Reply with the single word two.');
  assert.equal(outcome(after), 'completed');
  const refs = after.at(-1)!.providerRefs as { conversationId?: string; historyAnchor?: string };
  const original = binding()?.conversationId;
  assert.ok(refs.conversationId && original && refs.conversationId !== original, 'a new conversation');
  assert.ok(refs.historyAnchor?.startsWith(`claude-fork-v2:${refs.conversationId}:`), refs.historyAnchor);
  assert.ok(await session.close({ reason: 'shutdown' }) === undefined, 'Claude Code session cleanup completed.');
});
