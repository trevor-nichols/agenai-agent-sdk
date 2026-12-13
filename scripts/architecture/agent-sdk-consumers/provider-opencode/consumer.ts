// ------------------------------------------------------------------------------------------------
//                consumer.ts - OpenCode through @agen-ai/agent-host from packed tarballs - Dependencies: SDK
// ------------------------------------------------------------------------------------------------

import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createAgentHost, type AgentHostTurnHandlers } from '@agen-ai/agent-host';
import { createOpenCodeProviderDriver } from '@agen-ai/provider-opencode/node';
import { startScriptedOpenCodeServer, writeScriptedOpenCodeExecutable } from '@agen-ai/provider-opencode/testing';

type Event = Parameters<NonNullable<AgentHostTurnHandlers['onEvent']>>[0];

const root = await realpath(await mkdtemp(join(tmpdir(), 'agen-ai-provider-opencode-')));
const [bin, cwd, home, server] = ['bin', 'workspace', 'home', 'server'].map((name) => join(root, name)) as [string, string, string, string];
for (const directory of [bin, cwd, home, server]) await mkdir(directory);
const lines: string[] = [];
const say = (line: string) => lines.push(`provider-opencode: ${line}`);

function collect(events: Event[], answer?: string): AgentHostTurnHandlers {
  return {
    onEvent: (event) => { events.push(event); },
    onRequest: async (request) => (request.requestKind === 'approval' && answer
      ? { requestKind: 'approval', requestId: request.requestId, disposition: 'selected', optionId: answer as never } : null),
  };
}

try {
  // Spawn mode: the provider starts the scripted `opencode serve` in the session's directory.
  const scripted = writeScriptedOpenCodeExecutable({ directory: bin,
    scenario: { events: ['native-turn', 'todos-mcp-question-subagent'] } });
  const spawned = await createAgentHost({ drivers: [createOpenCodeProviderDriver()], instances: [{
    providerKey: 'opencode' as never, instanceId: 'opencode:spawn' as never,
    driverConfiguration: { binaryPath: scripted.binaryPath, credentials: { providerEnv: { OPENAI_API_KEY: 'consumer-test-key' } },
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home } },
  }] });
  try {
    const session = await spawned.openSession({ instanceId: 'opencode:spawn', cwd });
    const first: Event[] = [];
    await session.run('Inspect the workspace and update notes', collect(first, 'always'));
    const completed = first.flatMap((event) => event.type === 'item.completed' ? [event.payload] : []);
    const command = completed.find((item) => item.itemKind === 'command_execution');
    say(`command_execution ${command?.status}`);
    const change = completed.find((item) => item.itemKind === 'file_change');
    say(`file_change ${change?.itemKind === 'file_change' ? change.details?.changes[0]?.path : 'none'}`);
    const approval = first.flatMap((event) => event.type === 'request.opened' ? [event.payload.request] : [])[0];
    say(`approval options=${approval?.requestKind === 'approval' ? approval.options.map((option) => option.optionId).join(',') : ''} answered=always`);

    const second: Event[] = [];
    await session.run('Plan, ask and delegate', collect(second, 'once'));
    const plan = second.flatMap((event) => event.type === 'turn.plan.updated' ? [event.payload.steps] : []).at(-1);
    say(`plan steps=${plan?.length ?? 0}`);
    const nodes = new Set(second.flatMap((event) => event.type === 'collaboration.updated' ? [event.payload.node.collaborationId] : []));
    say(`collaboration.updated nodes=${nodes.size}`);
    const usage = second.flatMap((event) => event.type === 'usage.observed' ? [event.payload] : []).at(-1);
    say(`usage observed descendants=${usage?.view.population.descendants}`);
    await session.close();
  } finally {
    await spawned.dispose();
  }

  // Attach mode: the application runs the server; the provider spawns nothing and never stops it.
  const running = await startScriptedOpenCodeServer({ directory: server, cwd, recording: 'native-turn' });
  const attached = await createAgentHost({ drivers: [createOpenCodeProviderDriver()], instances: [{
    providerKey: 'opencode' as never, instanceId: 'opencode:attach' as never, driverConfiguration: { server: { kind: 'attach', url: running.url } },
  }] });
  try {
    const session = await attached.openSession({ instanceId: 'opencode:attach', cwd });
    const events: Event[] = [];
    await session.run('Inspect the workspace and update notes', collect(events, 'once'));
    await session.close();
    const ran = events.some((event) => event.type === 'item.completed' && event.payload.itemKind === 'command_execution');
    const spawnedNothing = running.requests().filter((entry) => entry.kind === 'launch').length === 1;
    if (ran && spawnedNothing) say('attach ok');
  } finally {
    await attached.dispose();
    await running.stop();
  }
  say('ok');
} finally {
  await rm(root, { recursive: true, force: true });
}

process.stdout.write(`${lines.join('\n')}\n`);
