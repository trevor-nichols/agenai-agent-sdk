// ------------------------------------------------------------------------------------------------
//                harness.ts - Driver, scripted SDK and validating registry for behavior tests
// ------------------------------------------------------------------------------------------------

import { chmod, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';

import {
  parseAgentConfigurationRevisionId, parseAgentInstanceId, parseAgentSessionId, parseAgentTurnId,
  type AgentEvent, type AgentRequest, type AgentRequestResolution,
} from '@agen-ai/agent-protocol';
import { createAgentProviderRegistry, type AgentProviderOutput } from '@agen-ai/agent-runtime';
import { createClaudeCodeProviderDriver, type ClaudeCodeProviderOptions } from '@agen-ai/provider-claude-code/node';
import { createScriptedClaudeSdk, loadClaudeCodeCliProbes, loadClaudeCodeFixture, type ClaudeCodeSdkFixture } from '@agen-ai/provider-claude-code/testing';

import { TEST_CREDENTIALS } from './testRoute.js';

export const FAKE_API_KEY = 'sk-ant-api03-FAKE-TEST-0000000000000000';

/** A shell `claude` answering the recorded --version, --help and auth status probes. */
export async function writeProbeClaude(directory: string, status: 'loggedOut' | 'apiKey' | 'subscription' = 'subscription'): Promise<string> {
  const probes = loadClaudeCodeCliProbes() as { version: { bundled: string }; help: { bundled: string };
    authHelp: { login: string }; authStatus: Record<string, { exitCode: number; stdout: string }> };
  const files = { version: probes.version.bundled, help: probes.help.bundled, login: probes.authHelp.login, status: probes.authStatus[status]!.stdout };
  for (const [name, text] of Object.entries(files)) await writeFile(join(directory, `${name}.txt`), text);
  const path = join(directory, 'claude');
  await writeFile(path, `#!/bin/sh
case "$1 $2 $3" in
  "--version  ") cat "${directory}/version.txt" ;;
  "--help  ") cat "${directory}/help.txt" ;;
  "auth help login") cat "${directory}/login.txt" ;;
  "auth status --json") cat "${directory}/status.txt"; exit ${probes.authStatus[status]!.exitCode} ;;
  *) exit 2 ;;
esac
`);
  await chmod(path, 0o755);
  return path;
}

export async function temporaryDirectory(t: Pick<TestContext, 'after'>): Promise<string> {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'agen-ai-claude-code-')));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return directory;
}

export async function openTestInstance(t: Pick<TestContext, 'after'>, scenarios: readonly (string | ClaudeCodeSdkFixture)[],
  options: Partial<ClaudeCodeProviderOptions> = {}, sdkInput: Parameters<typeof createScriptedClaudeSdk>[1] = {}) {
  const directory = await temporaryDirectory(t);
  const sdk = createScriptedClaudeSdk(scenarios.map((entry) => typeof entry === 'string' ? loadClaudeCodeFixture(entry) : entry), sdkInput);
  const executable = await writeProbeClaude(directory);
  const diagnostics: unknown[] = [];
  // A test's own variables join the throwaway HOME, which every process Claude Code would start inherits.
  const driver = createClaudeCodeProviderDriver({
    sdk: async () => sdk as never, pathToClaudeCodeExecutable: executable, credentials: TEST_CREDENTIALS,
    onDiagnostic: (diagnostic) => diagnostics.push(diagnostic), ...options, env: { PATH: '/usr/bin:/bin', HOME: directory, CLAUDE_CONFIG_DIR: join(directory, '.claude'), ...options.env },
  });
  const definition = { providerKey: driver.providerKey, instanceId: parseAgentInstanceId('claude-test'), driverConfiguration: {} };
  const registry = await createAgentProviderRegistry({ drivers: [driver], definitions: [definition] });
  t.after(() => registry.dispose());
  const instance = registry.requireInstance(definition.instanceId);
  return { sdk, instance, registry, directory, diagnostics, executable };
}

/** The driver materialized without the registry, for controls the registry's own lifecycle checks would refuse first. */
export async function openDriverInstance(t: Pick<TestContext, 'after'>, scenarios: readonly (string | ClaudeCodeSdkFixture)[],
  options: Partial<ClaudeCodeProviderOptions> = {}, sdkInput: Parameters<typeof createScriptedClaudeSdk>[1] = {}) {
  const directory = await temporaryDirectory(t);
  const sdk = createScriptedClaudeSdk(scenarios.map((entry) => typeof entry === 'string' ? loadClaudeCodeFixture(entry) : entry), sdkInput);
  const driver = createClaudeCodeProviderDriver({ sdk: async () => sdk as never, pathToClaudeCodeExecutable: await writeProbeClaude(directory),
    credentials: TEST_CREDENTIALS, ...options, env: { PATH: '/usr/bin:/bin', HOME: directory, CLAUDE_CONFIG_DIR: join(directory, '.claude'), ...options.env } });
  const instance = await driver.materialize({ providerKey: driver.providerKey, instanceId: parseAgentInstanceId('claude-test'), driverConfiguration: {} });
  t.after(async () => instance.dispose());
  return { sdk, instance, directory };
}

export const sessionConfiguration = {
  kind: 'selected' as const, revision: parseAgentConfigurationRevisionId('claude-configuration-1'), catalogRevision: 1, selections: [],
};

export async function openTestSession(instance: Awaited<ReturnType<typeof openTestInstance>>['instance'], directory: string, id = 'claude-session-1') {
  let binding: unknown;
  const session = await instance.adapter.createSession({
    sessionId: parseAgentSessionId(id), workingDirectory: directory, configuration: sessionConfiguration,
    onBindingCreated: (created) => { binding = created; },
  });
  return { session, binding };
}

export interface TurnRecord {
  readonly events: AgentEvent[];
  readonly outputs: AgentProviderOutput[];
  readonly requests: AgentRequest[];
  readonly receipts: unknown[];
}

/** One turn with its sole reader; each request is answered by `answer` while the reader keeps reading. */
export async function runTestTurn(session: { startTurn: (input: never) => { outputs: AsyncIterable<AgentProviderOutput>;
  resolveRequest: (input: { resolution: AgentRequestResolution }) => Promise<unknown> } }, text: string,
answer: (request: AgentRequest) => AgentRequestResolution | undefined, turnId = 'turn-1', mode: 'default' | 'plan' = 'default'): Promise<TurnRecord> {
  const record: TurnRecord = { events: [], outputs: [], requests: [], receipts: [] };
  const execution = session.startTurn({
    turnId: parseAgentTurnId(turnId), interactionMode: mode, parts: [{ type: 'text', text }],
  } as never);
  const answers: Promise<unknown>[] = [];
  for await (const output of execution.outputs) {
    record.outputs.push(output);
    if (output.kind !== 'event') continue;
    record.events.push(output.event);
    if (output.event.type === 'request.opened') {
      const request = output.event.payload.request;
      record.requests.push(request);
      const resolution = answer(request);
      if (resolution) answers.push(execution.resolveRequest({ resolution }).then((receipt) => { record.receipts.push(receipt); }));
    }
  }
  await Promise.all(answers);
  return record;
}

export function approve(optionId: string) {
  return (request: AgentRequest): AgentRequestResolution | undefined => request.requestKind === 'approval'
    ? { requestKind: 'approval', requestId: request.requestId, disposition: 'selected', optionId: optionId as never } : undefined;
}
