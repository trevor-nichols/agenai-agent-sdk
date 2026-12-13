// ------------------------------------------------------------------------------------------------
//                consumer.ts - Claude Code through @agen-ai/agent-host from packed tarballs alone
// ------------------------------------------------------------------------------------------------
// Two recorded Claude Code sessions replayed by the scripted SDK from ./testing: a native turn with
// Bash, Write and Claude's own permission prompts, then a turn with native subagents. No key, no
// network, no Claude Code executable.

import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createAgentHost } from '@agen-ai/agent-host';
import { parseAgentInstanceId } from '@agen-ai/agent-protocol';
import { createClaudeCodeProviderDriver } from '@agen-ai/provider-claude-code/node';
import { createScriptedClaudeSdk, loadClaudeCodeFixture, type ClaudeCodeSdkFixture } from '@agen-ai/provider-claude-code/testing';

function firstTurn(name: string): ClaudeCodeSdkFixture {
  const fixture = loadClaudeCodeFixture(name);
  const end = fixture.events.findIndex((event) => event.kind === 'message' && (event.message as { type: string }).type === 'result');
  return { ...fixture, events: fixture.events.slice(0, end + 1) };
}

const workspace = await realpath(await mkdtemp(join(tmpdir(), 'agen-ai-claude-consumer-')));
// Each session's recording is chosen by its first prompt; the instance's own reads (its configuration
// catalog before any session) are answered from the recorded read results and take no session's recording.
const recordings: Record<string, ClaudeCodeSdkFixture> = {
  'Run the recorded native steps.': loadClaudeCodeFixture('native-turn'),
  'Review with native subagents.': firstTurn('subagents'),
};
const reads = loadClaudeCodeFixture('config').events.filter((event) => event.kind === 'client_result');
const sdk = createScriptedClaudeSdk((_options, prompt) => {
  const content = (prompt?.message as { content?: unknown } | undefined)?.content;
  const text = Array.isArray(content) ? (content[0] as { text?: string } | undefined)?.text : content;
  return typeof text === 'string' ? recordings[text] : undefined;
}, { reads });
const driver = createClaudeCodeProviderDriver({
  sdk: async () => sdk, pathToClaudeCodeExecutable: join(workspace, 'no-claude-installed'), env: { PATH: '/usr/bin:/bin', HOME: workspace },
});
const instanceId = parseAgentInstanceId('claude-consumer');
const host = await createAgentHost({ drivers: [driver], instances: [{ providerKey: driver.providerKey, instanceId, driverConfiguration: {} }] });
const items = new Set<string>();
const approvals: string[][] = [];
const answered: string[] = [];
let nodes = 0;
let usage = 0;
try {
  for (const prompt of ['Run the recorded native steps.', 'Review with native subagents.']) {
    const session = await host.openSession({ instanceId, cwd: workspace });
    await session.run(prompt, {
      onEvent(event) {
        if (event.type === 'item.completed') items.add((event.payload as { itemKind: string }).itemKind);
        if (event.type === 'collaboration.updated') nodes += 1;
        if (event.type === 'usage.observed') usage += 1;
      },
      async onRequest(request) {
        if (request.requestKind !== 'approval') return null;
        approvals.push(request.options.map((option) => option.optionId));
        const remember = request.options.find((option) => option.optionId === 'allow-remember');
        const option = remember ?? request.options.find((candidate) => candidate.optionId === 'allow-once')!;
        answered.push(option.optionId);
        return { requestKind: 'approval', requestId: request.requestId, disposition: 'selected', optionId: option.optionId };
      },
    });
    await session.close();
  }
} finally {
  await host.dispose();
  await rm(workspace, { recursive: true, force: true });
}
const remembered = sdk.received.permissionReplies.some((reply) => Array.isArray((reply as { updatedPermissions?: unknown }).updatedPermissions));
process.stdout.write(`${JSON.stringify({
  example: 'provider-claude-code',
  items: ['collaboration_tool_call', 'command_execution', 'file_change'].filter((kind) => items.has(kind)),
  approvalOptions: approvals[0], answered: answered[0], rememberedRuleSentToClaude: remembered,
  collaborationUpdated: nodes > 0, usageObserved: usage > 0,
})}\n`);
