// ------------------------------------------------------------------------------------------------
//                failedSpawnChild.ts - A session whose working directory does not exist, in a process group of its own
// ------------------------------------------------------------------------------------------------
// Started detached by tests/failedSpawn.test.ts, so this process leads its own group and a canary it
// starts belongs to that group: a provider that signals its caller's group after a failed spawn
// (`kill(-0)`) can only end this group, never the test runner's. It prints the canary's pid, opens the
// session through the registry with the real SDK, waits out the provider's SIGTERM and SIGKILL graces,
// and prints how the opening settled.

import { spawn } from 'node:child_process';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { parseAgentInstanceId, parseAgentSessionId } from '@agen-ai/agent-protocol';
import { createAgentProviderRegistry } from '@agen-ai/agent-runtime';
import { createClaudeCodeProviderDriver } from '@agen-ai/provider-claude-code/node';
import { writeScriptedClaudeCodeExecutable } from '@agen-ai/provider-claude-code/testing';

import { sessionConfiguration } from './harness.js';

const say = (record: object) => process.stdout.write(`${JSON.stringify(record)}\n`);
const canary = spawn('/bin/sleep', ['60'], { stdio: 'ignore' });
// It stays in this group when this process exits; the test ends it.
canary.unref();
say({ canary: canary.pid });

const directory = await realpath(await mkdtemp(join(tmpdir(), 'agen-ai-claude-failed-spawn-')));
const executable = await writeScriptedClaudeCodeExecutable(directory, { frames: [] });
const driver = createClaudeCodeProviderDriver({
  pathToClaudeCodeExecutable: executable.path,
  env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: directory, CLAUDE_CONFIG_DIR: join(directory, '.claude'), ...executable.environment },
});
const definition = { providerKey: driver.providerKey, instanceId: parseAgentInstanceId('claude-failed-spawn'), driverConfiguration: {} };
const registry = await createAgentProviderRegistry({ drivers: [driver], definitions: [definition] });
let settled: Readonly<Record<string, unknown>>;
try {
  await registry.requireInstance(definition.instanceId).adapter.createSession({
    sessionId: parseAgentSessionId('claude-failed-spawn'), workingDirectory: join(directory, 'absent'), configuration: sessionConfiguration,
    onBindingCreated: () => undefined,
  });
  settled = { opened: true };
} catch (error) {
  const failure = error as { reasonCode?: unknown; code?: unknown; message?: unknown };
  settled = { rejected: failure.reasonCode ?? failure.code ?? failure.message };
}
// The provider ends a group with SIGTERM, then SIGKILL, two seconds apart: a signal it sends to the wrong group lands before this.
await delay(6_000);
await registry.dispose();
await rm(directory, { recursive: true, force: true });
say(settled);
