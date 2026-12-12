// ------------------------------------------------------------------------------------------------
//                consumer.ts - Codex through the agent host from installed tarballs - Dependencies: agent-host, provider-codex
// ------------------------------------------------------------------------------------------------

import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { parseAgentInstanceId, type AgentEvent } from '@agen-ai/agent-protocol';
import { createAgentHost } from '@agen-ai/agent-host';
import { CODEX_PROVIDER_KEY } from '@agen-ai/provider-codex';
import { createCodexProviderDriver } from '@agen-ai/provider-codex/node';
import { writeScriptedCodexExecutable } from '@agen-ai/provider-codex/testing';

// A scripted `codex` replays recorded codex-cli traffic as a real child process; no network or credential.
const INSTANCE = 'codex-scripted';
const root = await realpath(await mkdtemp(join(tmpdir(), 'agen-ai-provider-codex-')));
const workspace = join(root, 'workspace');
await mkdir(workspace);
const binaryPath = await writeScriptedCodexExecutable({
  directory: join(root, 'codex'),
  turns: ['native-subagent-turn', 'file-change-turn'],
});

const host = await createAgentHost({
  drivers: [createCodexProviderDriver()],
  instances: [{
    providerKey: CODEX_PROVIDER_KEY,
    instanceId: parseAgentInstanceId(INSTANCE),
    driverConfiguration: { binaryPath, catalogWorkingDirectory: workspace },
  }],
});

const events: AgentEvent[] = [];
const approvals: { options: readonly string[]; answered: string }[] = [];
try {
  const session = await host.openSession({ instanceId: INSTANCE, cwd: workspace });
  const outcomes: string[] = [];
  for (const prompt of ['Write parser tests.', 'Create hello.txt.']) {
    const result = await session.run(prompt, {
      onEvent: (event) => { events.push(event); },
      onRequest: async (request) => {
        if (request.requestKind !== 'approval') return null;
        const chosen = request.options[0]!;
        approvals.push({ options: request.options.map((option) => option.optionId), answered: chosen.optionId });
        return { requestKind: 'approval', requestId: request.requestId, disposition: 'selected', optionId: chosen.optionId };
      },
    });
    outcomes.push(result.outcome);
  }
  const usage = session.usage();
  await session.close();

  const completed = events.flatMap((event) => event.type === 'item.completed' ? [event.payload] : []);
  const status = (kind: string) => completed.find((item) => item.itemKind === kind)?.status;
  const fileChange = completed.find((item) => item.itemKind === 'file_change');
  const paths = fileChange?.itemKind === 'file_change' ? fileChange.details?.changes.map((change) => change.path) ?? [] : [];
  const nodes = new Set(events.flatMap((event) => event.type === 'collaboration.updated' ? [event.payload.node.collaborationId] : []));
  const observed = events.flatMap((event) => event.type === 'usage.observed' ? [event.payload] : []).at(-1);
  const total = usage?.total.counters;
  process.stdout.write(`${JSON.stringify({
    example: 'provider-codex',
    outcomes,
    commandExecution: status('command_execution'),
    mcpToolCall: status('mcp_tool_call'),
    approvals,
    collaboration: { nodes: nodes.size },
    usage: {
      inputTokens: total?.inputTokens,
      outputTokens: total?.outputTokens,
      descendants: observed?.view.population.descendants,
    },
    fileChange: paths,
  })}\n`);
} finally {
  await host.dispose();
  await rm(root, { recursive: true, force: true });
}
