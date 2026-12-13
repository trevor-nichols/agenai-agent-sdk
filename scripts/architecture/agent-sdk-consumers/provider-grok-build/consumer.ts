// ------------------------------------------------------------------------------------------------
//                consumer.ts - Grok's packed wire mappings and host ownership
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createAgentHost } from '@agen-ai/agent-host';
import { parseAgentConfigurationRevisionId, parseAgentInstanceId, parseAgentSessionId, parseAgentTurnId, type AgentRequestResolution } from '@agen-ai/agent-protocol';
import { createAgentProviderRegistry } from '@agen-ai/agent-runtime';
import { createGrokBuildProviderDriver } from '@agen-ai/provider-grok-build/node';
import { createScriptedGrokBuildProcess, writeScriptedGrokBuildExecutable } from '@agen-ai/provider-grok-build/testing';

const cwd = await realpath(await mkdtemp(join(tmpdir(), 'agen-ai-grok-build-packed-')));
const env = {
  PATH: '/usr/bin:/bin', HOME: cwd,
  NODE_OPTIONS: `--import=${new URL('../offline-guard.mjs', import.meta.url).href}`,
};
const credentials = { apiKey: 'consumer-test-key' };
const firstId = parseAgentInstanceId('shell-permission');
const secondId = parseAgentInstanceId('subagent');
const configuration = { kind: 'selected', revision: parseAgentConfigurationRevisionId('packed-grok-config'), catalogRevision: 1, selections: [] } as const;

try {
  const driver = createGrokBuildProviderDriver();
  const definitions = await Promise.all(([
    [firstId, 'v1.0.77/shell-permission-and-question'], [secondId, 'v1.0.77/subagent-permission'],
  ] as const).map(async ([instanceId, recording]) => ({
    instanceId, providerKey: driver.providerKey,
    driverConfiguration: {
      binaryPath: await writeScriptedGrokBuildExecutable({ directory: join(cwd, instanceId), recording }),
      catalogWorkingDirectory: cwd, credentials, env,
    },
  })));
  const registry = await createAgentProviderRegistry({ drivers: [driver], definitions });
  try {
    for (const instanceId of [firstId, secondId]) {
      const session = await registry.requireInstance(instanceId).adapter.createSession({
        sessionId: parseAgentSessionId(`packed:${instanceId}`), workingDirectory: cwd, configuration, onBindingCreated() {},
      });
      let commandCompleted = false;
      let descendants: string | undefined;
      let approvals: string | undefined;
      let chosen: string | undefined;
      let answered = false;
      let outcome: string | undefined;
      const nodes = new Set<string>();
      const receipts = [];
      const turn = session.startTurn({ turnId: parseAgentTurnId('packed-grok-turn'), interactionMode: 'default',
        parts: [{ type: 'text', text: 'Run the recorded turn.' }] });
      for await (const output of turn.outputs) {
        if (output.kind !== 'event') continue;
        const { event } = output;
        if (event.type === 'item.completed' && event.payload.itemKind === 'command_execution') commandCompleted = true;
        if (event.type === 'usage.observed') descendants = event.payload.view.population.descendants;
        if (event.type === 'collaboration.updated') nodes.add(event.payload.node.collaborationId);
        if (event.type === 'turn.completed') outcome = event.payload.outcome;
        if (event.type !== 'request.opened') continue;
        const { request } = event.payload;
        let resolution: AgentRequestResolution;
        if (request.requestKind === 'approval') {
          const option = request.options.find((item) => item.optionId === 'allow-once');
          assert.ok(option);
          approvals = request.options.map((item) => item.optionId).join(',');
          chosen = option.optionId;
          resolution = { requestKind: 'approval', requestId: request.requestId, disposition: 'selected', optionId: option.optionId };
        } else {
          const field = request.fields[0];
          assert.ok(field?.kind === 'single_select' && field.options[0]);
          answered = true;
          resolution = { requestKind: 'elicitation', requestId: request.requestId, disposition: 'answered', answers: [
            { fieldId: field.fieldId, kind: 'single_select', value: field.options[0].value },
          ] };
        }
        receipts.push(turn.resolveRequest({ resolution }));
      }
      assert.deepEqual((await Promise.all(receipts)).map(({ status }) => status), ['delivered', 'delivered']);
      assert.equal(outcome, 'completed');
      if (instanceId === firstId) {
        assert.equal(commandCompleted, true);
        assert.equal(answered, true);
        process.stdout.write([
          'provider-grok-build: command_execution completed',
          `provider-grok-build: approval options=${approvals} answered=${chosen}`,
          'provider-grok-build: elicitation answered',
          `provider-grok-build: usage observed descendants=${descendants}`,
          'provider-grok-build: ok',
        ].join('\n') + '\n');
      } else process.stdout.write(`provider-grok-build: collaboration.updated nodes=${nodes.size}\n`);
      await session.close({ reason: 'other' });
    }
  } finally { await registry.dispose(); }

  const requestTimeoutMs = 500;
  const peer = createScriptedGrokBuildProcess({
    async onPrompt(turn) {
      const { sessionId } = turn.prompt.params as { sessionId: string };
      const answer = await turn.request('session/request_permission', {
        sessionId, toolCall: { toolCallId: 'deadline-proof', kind: 'edit', title: 'Review an edit' },
        options: [
          { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject-once', name: 'Reject once', kind: 'reject_once' },
        ],
      }, { acknowledge: false });
      assert.deepEqual(answer.result, { outcome: { outcome: 'selected', optionId: 'allow-once' } });
      await delay(3 * requestTimeoutMs);
      return { stopReason: 'end_turn', _meta: { promptId: turn.promptId } };
    },
  });
  const hostDriver = createGrokBuildProviderDriver({ processFactory: peer.processFactory });
  const host = await createAgentHost({ drivers: [hostDriver], instances: [definitions[0]!], limits: { requestTimeoutMs } });
  try {
    const shell = await host.openSession({ instanceId: firstId, cwd });
    const result = await shell.run('Try an edit with a native approval.', {
      async onRequest(request) {
        assert.equal(request.requestKind, 'approval');
        const option = request.options.find(({ optionId }) => optionId === 'allow-once');
        assert.ok(option);
        return { requestKind: 'approval', requestId: request.requestId, disposition: 'selected', optionId: option.optionId };
      },
    });
    assert.equal(result.outcome, 'completed');
    assert.equal(peer.received.some(({ method }) => method === 'session/cancel'), false);
    assert.deepEqual(peer.received.find(({ id, method }) => id === 1_000 && method === undefined)?.result,
      { outcome: { outcome: 'selected', optionId: 'allow-once' } });
    process.stdout.write('provider-grok-build: host completed a turn longer than the approval deadline\n');
    await shell.close();
  } finally { await host.dispose(); }
} finally { await rm(cwd, { recursive: true, force: true }); }
