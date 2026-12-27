// ------------------------------------------------------------------------------------------------
//                consumer.ts - Codex through the agent host from installed tarballs - Dependencies: agent-host, provider-codex
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { parseAgentInstanceId, parseAgentSessionId, type AgentEvent } from '@agen-ai/agent-protocol';
import { createAgentHost, type AgentHost } from '@agen-ai/agent-host';
import { CODEX_PROVIDER_KEY } from '@agen-ai/provider-codex';
import { createCodexProviderDriver } from '@agen-ai/provider-codex/node';
import { writeScriptedCodexExecutable } from '@agen-ai/provider-codex/testing';
import { verifyCodex } from './verification.js';

// A scripted `codex` replays recorded codex-cli traffic as a real child process; no network or credential.
const instanceId = parseAgentInstanceId('codex-scripted');
const sessionId = parseAgentSessionId('codex-scripted-session');

async function scriptedHost(root: string, workspace: string) {
  const homePath = join(root, '.codex');
  await mkdir(homePath);
  await mkdir(workspace);
  const binaryPath = await writeScriptedCodexExecutable({
    directory: join(root, 'codex'),
    turns: ['native-subagent-turn', 'file-change-turn'],
  });
  return createAgentHost({
    drivers: [createCodexProviderDriver()],
    instances: [{
      providerKey: CODEX_PROVIDER_KEY,
      instanceId,
      driverConfiguration: { binaryPath, homePath, env: { HOME: root }, catalogWorkingDirectory: workspace },
    }],
  });
}

const root = await realpath(await mkdtemp(join(tmpdir(), 'agen-ai-provider-codex-')));
const workspace = join(root, 'workspace');
const events: AgentEvent[] = [];
const approvals: { options: readonly string[]; answered: string }[] = [];
let host: AgentHost | undefined;
try {
  host = await scriptedHost(root, workspace);
  const session = await host.openSession({
    instanceId, sessionId, cwd: workspace, configuration: { model: 'gpt-5.6-luna', reasoning_effort: 'low' },
  });
  assert.equal(session.sessionId, sessionId);
  const outcomes: string[] = [];
  const terminalSources: string[] = [];
  for (const prompt of ['Write parser tests.', 'Create hello.txt.']) {
    const terminalIds: string[] = [];
    const result = await session.run(prompt, {
      onEvent: (event) => { events.push(event); },
      onOutput: (output) => {
        if (output.kind !== 'event' || output.event.type !== 'turn.completed') return;
        assert.equal(output.event.sessionId, sessionId);
        assert.equal(output.evidence?.category, 'provider_event');
        terminalIds.push(output.event.turnId);
        terminalSources.push(output.evidence.source);
      },
      onRequest: async (request) => {
        if (request.requestKind !== 'approval') return null;
        const chosen = request.options[0]!;
        approvals.push({ options: request.options.map((option) => option.optionId), answered: chosen.optionId });
        return { requestKind: 'approval', requestId: request.requestId, disposition: 'selected', optionId: chosen.optionId };
      },
    });
    assert.deepEqual(terminalIds, [result.turnId]);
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
    verified: await verifyCodex(root, workspace),
    outcomes,
    terminalSources,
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
  try {
    await host?.dispose();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
