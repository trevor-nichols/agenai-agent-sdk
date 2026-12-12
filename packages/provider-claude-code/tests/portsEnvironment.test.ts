// ------------------------------------------------------------------------------------------------
//                portsEnvironment.test.ts - Claude Code's own commands, agents, skills, plugins and MCP servers
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentEnvironmentId } from '@agen-ai/agent-protocol';
import { createScriptedClaudeSdk, loadClaudeCodeFixture, type ClaudeCodeSdkFixture } from '@agen-ai/provider-claude-code/testing';

import { openTestInstance, openTestSession, runTestTurn, sessionConfiguration } from './support/harness.js';

const config = loadClaudeCodeFixture('config');
const recorded = (action: string) => config.events.find((event) => event.kind === 'client_result' && event.action === action)!;
const commands = recorded('supportedCommands').result as { name: string }[];
const agents = recorded('supportedAgents').result as { name: string }[];
const environmentId = parseAgentEnvironmentId('claude-environment:test');
/** The recorded lists Claude answered, then the recorded config turn without its configuration changes. */
const reads: ClaudeCodeSdkFixture = { scenario: 'environment-reads', events: [recorded('supportedCommands'), recorded('supportedAgents'),
  recorded('mcpServerStatus')] };
const turn: ClaudeCodeSdkFixture = { ...config, events: [...config.events.filter((event) => event.kind !== 'end'
  && !(event.kind === 'client' && /^(setPermissionMode|setModel|applyFlagSettings)/u.test(String(event.action)))),
// The session stays open, waiting for a next prompt, until it is closed.
{ kind: 'client', action: 'push_user', message: {} }] };

type Domain = { kind: string; extent?: string; completeness?: string; reasons: string[]; catalog?: Record<string, { name: string; kind?: string;
  source?: { scope: string; origin: string }; status?: string; servers?: { tools: unknown[] }[] }[]> };
type Snapshot = Record<'content' | 'commands' | 'extensions' | 'integrations', Domain> & { environmentId: string };

test('instance discovery lists Claude\'s commands, agents and MCP servers from a short-lived query in the working directory', async (t) => {
  const { instance, sdk, directory } = await openTestInstance(t, [reads]);
  assert.equal(instance.environment.kind, 'read');
  if (instance.environment.kind !== 'read') return;
  const snapshot = await instance.environment.readEnvironment({ signal: new AbortController().signal, environmentId,
    workingDirectory: directory, configuration: sessionConfiguration }) as unknown as Snapshot;
  assert.equal(snapshot.environmentId, environmentId);
  assert.equal(sdk.received.options[0]!.cwd, directory);
  assert.ok(sdk.received.controls.some((control) => control.action === 'close'));
  assert.deepEqual([snapshot.commands.kind, snapshot.commands.extent], ['available', 'workspace_discovery']);
  assert.deepEqual(snapshot.commands.catalog!.commands!.map((entry) => entry.name).sort(), commands.map((entry) => entry.name).sort());
  assert.ok(snapshot.commands.catalog!.commands!.every((entry) => entry.source!.origin === 'bundled'), 'every recorded row is built in');
  assert.deepEqual([snapshot.commands.completeness, snapshot.commands.reasons], ['partial', ['missing_metadata']], 'aliases and hints have no field');
  assert.deepEqual(snapshot.content.catalog!.content!.map((entry) => [entry.kind, entry.name]).sort(),
    agents.map((agent) => ['agent_definition', agent.name]).sort());
  assert.ok(snapshot.content.reasons.includes('missing_metadata'), 'skills are named only by a session');
  assert.equal(snapshot.extensions.kind, 'not_initialized');
  const [mcp] = snapshot.integrations.catalog!.integrations!;
  assert.deepEqual([snapshot.integrations.catalog!.integrations!.length, mcp!.name, mcp!.status], [1, 'spike-echo', 'starting']);
  assert.equal(JSON.stringify(snapshot).includes('/opt/claude-spike'), false, 'MCP configuration is not published');
});

test('session observation adds the skills and plugins of Claude\'s init frame once a turn has run', async (t) => {
  const { instance, directory } = await openTestInstance(t, [turn]);
  const { session } = await openTestSession(instance, directory);
  assert.equal(session.environment.kind, 'read');
  if (session.environment.kind !== 'read') return;
  const before = await session.environment.readEnvironment({ signal: new AbortController().signal, environmentId }) as unknown as Snapshot;
  assert.equal(before.extensions.kind, 'not_initialized');
  await runTestTurn(session as never, 'Reply.', () => undefined);
  const after = await session.environment.readEnvironment({ signal: new AbortController().signal, environmentId }) as unknown as Snapshot;
  const init = turn.events.find((event) => event.kind === 'message' && (event.message as { subtype?: string }).subtype === 'init')!
    .message as { skills: string[]; plugins: { name: string }[] };
  assert.equal(after.commands.extent, 'session');
  assert.deepEqual(after.content.catalog!.content!.filter((entry) => entry.kind === 'skill').map((entry) => entry.name).sort(), [...init.skills].sort());
  assert.deepEqual(after.extensions.catalog!.extensions!.map((entry) => [entry.name, entry.source!.origin]).sort(),
    init.plugins.map((plugin) => [plugin.name, 'plugin']).sort());
  await session.close({ reason: 'shutdown' });
});

test('a list Claude does not answer is unavailable, never an empty catalog', async (t) => {
  const sdk = createScriptedClaudeSdk([reads]);
  const unanswered = {
    version: sdk.version,
    query(params: never) {
      const query = sdk.query(params);
      Object.defineProperty(query, 'mcpServerStatus', { value: async () => { throw new Error('Claude Code did not answer.'); } });
      return query;
    },
  };
  const { instance, directory } = await openTestInstance(t, [], { sdk: async () => unanswered as never });
  if (instance.environment.kind !== 'read') return assert.fail('environment discovery is supported');
  const snapshot = await instance.environment.readEnvironment({ signal: new AbortController().signal, environmentId,
    workingDirectory: directory, configuration: sessionConfiguration }) as unknown as Snapshot;
  assert.deepEqual(snapshot.integrations, { kind: 'unavailable', reasons: ['transient_failure'] });
  assert.equal(snapshot.commands.kind, 'available');
});
