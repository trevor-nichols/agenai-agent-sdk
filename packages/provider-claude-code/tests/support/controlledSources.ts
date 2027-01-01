// ------------------------------------------------------------------------------------------------
//                controlledSources.ts - Installed SDK with an isolated scripted Claude Code executable
// ------------------------------------------------------------------------------------------------

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { TestContext } from 'node:test';

import { parseAgentInstanceId, parseAgentSessionId } from '@agen-ai/agent-protocol';
import { createAgentProviderRegistry } from '@agen-ai/agent-runtime';
import { writeScriptedClaudeCodeExecutable } from '@agen-ai/provider-claude-code/testing';

import type { ClaudeCodeControlField, ClaudeCodeControlSelection } from '../../src/controlTypes.js';
import { createClaudeCodeControlledProvider, type ClaudeCodeControlledProviderOptions } from '../../src/node/controls/index.js';
import { FAKE_API_KEY, temporaryDirectory } from './harness.js';
import { INITIALIZE, readTraffic, type ScriptedClaudeCodePeerStep } from './realPeer.js';
import { reply } from './reportPeer.js';

export const sourcePolicy = { settingSources: [], strictMcpConfig: true, mcpServers: 'empty' } as const;
export const model = { value: 'claude-sonnet-4-6', displayName: 'Sonnet 4.6', supportsEffort: true, supportedEffortLevels: ['low', 'high'] };
export const keyAccount = { apiProvider: 'firstParty', tokenSource: 'none', apiKeySource: 'ANTHROPIC_API_KEY' };
export const loginAccount = { apiProvider: 'firstParty', tokenSource: 'claude.ai', email: 'private@example.invalid' };
const instanceId = parseAgentInstanceId('controlled-claude-discovery');
export const sessionId = parseAgentSessionId('approved-claude-code');

export async function fixture(t: TestContext, input: {
  readonly login?: boolean;
  readonly home?: string;
  readonly help?: string;
  readonly steps?: readonly ScriptedClaudeCodePeerStep[];
  readonly settings?: Record<string, unknown>;
  readonly context?: Record<string, unknown>;
  readonly overrides?: Record<string, unknown>;
  readonly options?: Partial<ClaudeCodeControlledProviderOptions>;
} = {}) {
  const home = input.home ?? await temporaryDirectory(t);
  const workingDirectory = join(home, 'project');
  const configDir = join(home, 'config');
  await mkdir(workingDirectory, { recursive: true, mode: 0o700 });
  await mkdir(configDir, { recursive: true, mode: 0o700 });
  const executable = await writeScriptedClaudeCodeExecutable(home, {
    probes: { help: input.help ?? [
      '  --permission-mode <mode>  (choices: "acceptEdits", "auto", "bypassPermissions", "manual", "dontAsk", "plan")',
      '  --permission-prompts <target>', '  --restricted', '  --json-schema <schema>',
    ].join('\n') },
    peer: { steps: input.steps ?? [], responses: { initialize: [reply('initialize', {
      ...INITIALIZE.response.response, account: input.login ? loginAccount : keyAccount, models: [model], ...input.overrides,
    })], get_settings: [reply('settings', input.settings ?? { effective: {}, sources: [] })],
    ...(input.context && { get_context_usage: [reply('context', input.context)] }) } },
  });
  // Bake only the test harness's log and script paths into its file. No test-only env
  // variable is admitted by the provider. Log the names of credentials, never their values.
  const commands = join(home, 'commands');
  await writeFile(commands, '');
  const script = await readFile(executable.path, 'utf8');
  await writeFile(executable.path, script.replace('const readline =', `
    fs.appendFileSync(${JSON.stringify(commands)}, JSON.stringify({
      command: process.argv[2], cwd: process.cwd(), apiKey: !!process.env.ANTHROPIC_API_KEY
    }) + '\\n');
    Object.assign(process.env, ${JSON.stringify(executable.environment)});
    const readline =`));
  const options: ClaudeCodeControlledProviderOptions = {
    version: 1, readAuthority: () => 'scope-a', readApproval: () => null,
    credentials: input.login ? 'harness-login' : { apiKey: FAKE_API_KEY }, sourcePolicy,
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home }, configDir,
    pathToClaudeCodeExecutable: executable.path, ...input.options,
  };
  const controlled = createClaudeCodeControlledProvider(options);
  const definition = { instanceId, driverConfiguration: {}, providerKey: controlled.driver.providerKey };
  const registry = await createAgentProviderRegistry({ drivers: [controlled.driver], definitions: [definition] });
  t.after(() => registry.dispose());
  const instance = registry.requireInstance(instanceId);
  return {
    controlled, options, executable, instance, workingDirectory, dispose: () => registry.dispose(),
    commands: () => readTraffic<{ command: string; cwd: string; apiKey: boolean }>(commands),
    discover: (signal?: AbortSignal) => controlled.discover({ instanceId, workingDirectory, ...(signal && { signal }) }),
    prepare: (discovery: Parameters<typeof controlled.prepare>[0]['discovery'], extras: Partial<ClaudeCodeControlSelection> = {},
      requireBeforeInput?: readonly ClaudeCodeControlField[]) => controlled.prepare({
      discovery, selection: { ...options.sourcePolicy, model: model.value, effort: 'high', ...extras }, sessionId,
      ...(requireBeforeInput && { requireBeforeInput }), expiresAtMs: Date.now() + 60_000,
    }),
  };
}
