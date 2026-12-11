// ------------------------------------------------------------------------------------------------
//                realSdkExecutable.test.ts - The real Claude Agent SDK launching a scripted `claude` (E2)
// ------------------------------------------------------------------------------------------------

import { join } from 'node:path';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { parseAgentInstanceId, parseAgentSessionId, parseAgentTurnId } from '@agen-ai/agent-protocol';
import { createAgentProviderRegistry } from '@agen-ai/agent-runtime';
import { createClaudeCodeProviderDriver, type ClaudeCodeProviderOptions } from '@agen-ai/provider-claude-code/node';
import { writeScriptedClaudeCodeExecutable, type ScriptedClaudeCodeExecutableBehavior } from '@agen-ai/provider-claude-code/testing';
import { query, type Options } from '@anthropic-ai/claude-agent-sdk';

import { approve, FAKE_API_KEY, runTestTurn, sessionConfiguration, temporaryDirectory } from './support/harness.js';
import { controlsIn, INITIALIZE, readTraffic, repliesOut } from './support/realPeer.js';

const LOCKDOWN = /^--(disallowedTools|disallowed-tools|allowedTools|allowed-tools|strict-mcp-config|setting-sources|permission-prompts|agents|plugin-dir|settings)\b/u;

async function cliFrames(name: string) {
  const fixture = JSON.parse(await readFile(new URL(`../fixtures/claude-code-2.1.328/cli/${name}.json`, import.meta.url), 'utf8')) as {
    frames: NonNullable<ScriptedClaudeCodeExecutableBehavior['frames']>;
  };
  return fixture.frames;
}

async function open(t: Parameters<typeof temporaryDirectory>[0], behavior: ScriptedClaudeCodeExecutableBehavior,
  options: Partial<ClaudeCodeProviderOptions> = {}) {
  const directory = await temporaryDirectory(t);
  const executable = await writeScriptedClaudeCodeExecutable(directory, behavior);
  const diagnostics: { reasonCode: string; stderrBytes: number; signal: string | null }[] = [];
  const driver = createClaudeCodeProviderDriver({
    pathToClaudeCodeExecutable: executable.path,
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: directory, CLAUDE_CONFIG_DIR: join(directory, '.claude'), ...executable.environment },
    onDiagnostic: (diagnostic) => diagnostics.push(diagnostic as never), ...options,
  });
  const definition = { providerKey: driver.providerKey, instanceId: parseAgentInstanceId('claude-real-sdk'), driverConfiguration: {} };
  const registry = await createAgentProviderRegistry({ drivers: [driver], definitions: [definition] });
  t.after(() => registry.dispose());
  const launches = async () => (await readFile(executable.log, 'utf8')).trim().split('\n').filter(Boolean)
    .map((line) => JSON.parse(line) as { argv: string[]; envNames: string[] });
  return { instance: registry.requireInstance(definition.instanceId), directory, diagnostics, launches };
}

test('the real SDK runs a recorded native turn through the scripted claude with no lockdown flags', { timeout: 30_000 }, async (t) => {
  const { instance, directory, launches, diagnostics } = await open(t, { frames: await cliFrames('native-turn') });
  const session = await instance.adapter.createSession({
    sessionId: parseAgentSessionId('claude-real-1'), workingDirectory: directory, configuration: sessionConfiguration,
    onBindingCreated: () => undefined,
  });
  const turn = await runTestTurn(session as never, 'Do the recorded steps.', approve('allow-once'));
  assert.ok(turn.events.some((event) => event.type === 'item.completed' && (event.payload as { itemKind: string }).itemKind === 'command_execution'));
  assert.equal(turn.requests.length, 3);
  const opened = diagnostics.length;
  await session.close({ reason: 'shutdown' });
  const [launch] = await launches();
  assert.ok(launch);
  assert.deepEqual(launch.argv.filter((arg) => LOCKDOWN.test(arg)), []);
  assert.ok(launch.argv.includes('--tools=default') || launch.argv.includes('default'));
  assert.equal(launch.argv.some((arg) => arg.startsWith('--permission-mode')), false);
  assert.equal(launch.envNames.includes('ANTHROPIC_API_KEY'), false);
  assert.deepEqual(launch.envNames.filter((name) => /^(ANTHROPIC_BASE_URL|DISABLE_)/u.test(name)), []);
  // On macOS this sign-in route may use Claude's keychain, which is reported untraced once (src/node/ambient.ts).
  const keychain = (entry: { reasonCode: string }) => process.platform === 'darwin' && entry.reasonCode === 'claude_code_configuration_untraced';
  assert.equal(diagnostics.filter(keychain).length, process.platform === 'darwin' ? 1 : 0);
  assert.deepEqual(diagnostics.slice(opened).filter((entry) => !keychain(entry)), [], 'a provider-initiated close writes no diagnostic');
  // Before it, only the learning budget may have run out (a timing of the reads on a loaded runner, named as such), never anything else.
  assert.deepEqual(diagnostics.slice(0, opened).filter((entry) => entry.reasonCode !== 'claude_code_credentials_unsettled' && !keychain(entry)), []);
});

test('the key route adds ANTHROPIC_API_KEY and nothing else that disables Claude Code', { timeout: 30_000 }, async (t) => {
  const { instance, directory, launches } = await open(t, { frames: await cliFrames('native-turn') }, { credentials: { apiKey: FAKE_API_KEY } });
  const session = await instance.adapter.createSession({
    sessionId: parseAgentSessionId('claude-real-2'), workingDirectory: directory, configuration: sessionConfiguration,
    onBindingCreated: () => undefined,
  });
  await runTestTurn(session as never, 'Do the recorded steps.', approve('allow-once'));
  await session.close({ reason: 'shutdown' });
  const [launch] = await launches();
  assert.ok(launch!.envNames.includes('ANTHROPIC_API_KEY'));
  assert.deepEqual(launch!.envNames.filter((name) => /^(ANTHROPIC_BASE_URL|DISABLE_)/u.test(name)), []);
});

test('a startup refusal fails only the opening, with one diagnostic and its stderr byte count', { timeout: 30_000 }, async (t) => {
  const { instance, directory, diagnostics } = await open(t, { frames: [], exitAtStartup: 1, stderrBytes: 37 });
  await assert.rejects(Promise.resolve(instance.adapter.createSession({
    sessionId: parseAgentSessionId('claude-real-3'), workingDirectory: directory, configuration: sessionConfiguration,
    onBindingCreated: () => undefined,
  })));
  const failures = diagnostics.filter((diagnostic) => diagnostic.reasonCode === 'claude_code_session_start_failed');
  assert.equal(failures.length, 1);
  assert.equal(failures[0]!.stderrBytes, 37);
});

test('a crash during a turn fails that turn with one diagnostic and keeps no stderr text', { timeout: 30_000 }, async (t) => {
  const frames = await cliFrames('native-turn');
  const assistant = frames.findIndex((entry) => entry.direction === 'stdout' && (entry.frame as { type?: string }).type === 'assistant');
  const { instance, directory, diagnostics } = await open(t, { frames, killAfterFrame: assistant, stderrBytes: 11 });
  const session = await instance.adapter.createSession({
    sessionId: parseAgentSessionId('claude-real-4'), workingDirectory: directory, configuration: sessionConfiguration,
    onBindingCreated: () => undefined,
  });
  const turn = await runTestTurn(session as never, 'Do the recorded steps.', approve('allow-once'), 'turn-1');
  assert.equal((turn.events.at(-1)!.payload as { outcome: string }).outcome, 'failed');
  await session.close({ reason: 'shutdown' });
  const exits = diagnostics.filter((diagnostic) => diagnostic.reasonCode === 'claude_code_process_exited');
  assert.equal(exits.length, 1);
  assert.equal(exits[0]!.stderrBytes, 11);
  assert.equal(JSON.stringify(exits[0]).includes('xxxxxxxxxxx'), false);
  void parseAgentTurnId;
});

/** A server Claude Code would connect to; the scripted peer never does. */
const SERVERS = { svc: { type: 'http' as const, url: 'https://servers.example.invalid/mcp' } };

/** The real SDK alone against the scripted peer, until the peer has answered `initialize`: what each side saw of that exchange. */
async function initialize(t: Parameters<typeof temporaryDirectory>[0], options: Partial<Options>) {
  const directory = await temporaryDirectory(t);
  const executable = await writeScriptedClaudeCodeExecutable(directory, { peer: { responses: { initialize: [INITIALIZE] }, steps: [] } });
  let release = () => {};
  const closed = new Promise<void>((resolve) => { release = resolve; });
  const sdk = query({ prompt: (async function* () { await closed; })(), options: {
    cwd: directory, pathToClaudeCodeExecutable: executable.path,
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: directory, CLAUDE_CONFIG_DIR: join(directory, '.claude'), ...executable.environment },
    ...options } });
  t.after(() => { release(); sdk.close(); });
  const result = await sdk.initializationResult();
  const traffic = await readTraffic(executable.traffic);
  const [launch] = (await readFile(executable.log, 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as { argv: string[] });
  return { result, argv: launch!.argv, requests: controlsIn(traffic, 'initialize'), replies: repliesOut(traffic, 'initialize') };
}

test('an initialize carrying external MCP servers is answered that Claude Code took them, as 2.1.328 answers', { timeout: 30_000 }, async (t) => {
  const { result, argv, requests, replies } = await initialize(t, { mcpServers: SERVERS, mcpServersDelivery: 'initialize' });
  assert.equal(argv.some((arg) => arg.startsWith('--mcp-config')), false);
  assert.deepEqual(requests.map((request) => request.mcpServers), [SERVERS]);
  assert.deepEqual(replies.map((reply) => reply.response.response), [{ ...INITIALIZE.response.response, mcp_servers_applied: true }]);
  assert.equal(result.mcp_servers_applied, true);
});

for (const [label, options] of [['no MCP servers', {}], ['its MCP servers on the command line', { mcpServers: SERVERS, mcpServersDelivery: 'argv' }]] as const) {
  test(`a launch with ${label} sends an initialize carrying none, answered as recorded, with no acknowledgement`, { timeout: 30_000 }, async (t) => {
    const { result, argv, requests, replies } = await initialize(t, options);
    assert.equal(argv.some((arg) => arg.startsWith('--mcp-config')), 'mcpServers' in options);
    assert.deepEqual(requests.map((request) => Object.hasOwn(request, 'mcpServers')), [false]);
    assert.deepEqual(replies.map((reply) => reply.response.response), [INITIALIZE.response.response]);
    assert.equal(Object.hasOwn(result, 'mcp_servers_applied'), false);
  });
}
