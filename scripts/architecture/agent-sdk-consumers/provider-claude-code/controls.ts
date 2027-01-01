// ------------------------------------------------------------------------------------------------
//                controls.ts - A fresh Claude session through Agent Host and the installed Anthropic SDK
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { createAgentHost } from '@agen-ai/agent-host';
import { parseAgentInstanceId, parseAgentSessionId } from '@agen-ai/agent-protocol';
import { CLAUDE_CODE_PROVIDER_KEY, parseClaudeCodeControlReceipt } from '@agen-ai/provider-claude-code';
import { createClaudeCodeControlledProvider, type ClaudeCodeControlledProviderOptions } from '@agen-ai/provider-claude-code/node';
import { writeScriptedClaudeCodeExecutable } from '@agen-ai/provider-claude-code/testing';

const model = 'claude-fixture-1';
const sourcePolicy = { settingSources: [], strictMcpConfig: true, mcpServers: 'empty' } as const;
const response = (data: unknown) => ({
  type: 'control_response', response: { subtype: 'success', request_id: randomUUID(), response: data },
});

// The real peer writes into a local scripted CLI. Synthetic configuration belongs to the executable,
// so the controlled process does not need extra settings or a testing exception in its environment.
export async function claudeFixture(root: string, applied: 'low' | 'high') {
  const session_id = randomUUID();
  const uuid = randomUUID();
  const user_message_uuids = [uuid];
  const { path, traffic, environment } = await writeScriptedClaudeCodeExecutable(root, {
    peer: {
      responses: {
        initialize: [response({
          commands: [], agents: [], output_style: 'default', available_output_styles: ['default'],
          models: [{ value: model, displayName: 'Fixture', resolvedModel: model, supportsEffort: true,
            supportedEffortLevels: ['low', 'high'] }],
          account: { apiProvider: 'firstParty', apiKeySource: 'ANTHROPIC_API_KEY', tokenSource: 'none' },
          current_permission_mode: 'default', claude_code_version: '2.1.328',
        })],
        get_settings: [response({ applied: { effort: applied }, effective: {}, sources: [] })],
        mcp_status: [response({ mcpServers: [] })],
        get_context_usage: [response({ totalTokens: 12, maxTokens: 1000, isAutoCompactEnabled: true })],
      },
      steps: [
        { awaitUser: uuid },
        { write: { type: 'system', subtype: 'init', model, permissionMode: 'default', effort: applied,
          apiKeySource: 'ANTHROPIC_API_KEY', cwd: '/workspace/project', claude_code_version: '2.1.328',
          tools: [], mcp_servers: [], session_id, uuid: randomUUID(), user_message_uuids } },
        { write: { type: 'result', subtype: 'success', terminal_reason: 'completed', result: 'done', is_error: false,
          session_id, uuid: randomUUID(), user_message_uuids, usage: { input_tokens: 4, output_tokens: 1 }, num_turns: 1 } },
      ],
    },
  });
  const command = join(root, 'fixture-cli');
  await writeFile(command, ['#!/usr/bin/env node', `Object.assign(process.env, ${JSON.stringify(environment)});`,
    `require(${JSON.stringify(path)});`, ''].join('\n'), { mode: 0o700 });
  return {
    command,
    async inputs() {
      return (await readFile(traffic, 'utf8')).split('\n').filter(Boolean).flatMap(line => {
        const input = (JSON.parse(line) as { in?: string }).in;
        if (!input) return [];
        const message = JSON.parse(input) as { type: string; session_id: string; uuid: string };
        return message.type === 'user' ? [message] : [];
      });
    },
  };
}

export async function verifyControls(root: string, applied: 'low' | 'high') {
  const instanceId = parseAgentInstanceId('claude-local');
  const sessionId = parseAgentSessionId('claude-approved');
  const workingDirectory = join(root, 'trial');
  const configDir = join(root, 'state');
  await mkdir(workingDirectory);
  await mkdir(configDir);
  const cli = await claudeFixture(root, applied);
  let approval: ReturnType<ClaudeCodeControlledProviderOptions['readApproval']> = null;
  const marker = randomUUID();
  const provider = createClaudeCodeControlledProvider({
    version: 1, credentials: { apiKey: marker }, configDir, sourcePolicy,
    env: { HOME: root, PATH: dirname(process.execPath) }, pathToClaudeCodeExecutable: cli.command,
    readAuthority: () => 'approved-account-and-sources',
    readApproval: scope => scope.instanceId === instanceId && scope.sessionId === sessionId
      && scope.workingDirectory === workingDirectory ? approval : null,
  });
  const host = await createAgentHost({
    drivers: [provider.driver], instances: [{ instanceId, providerKey: CLAUDE_CODE_PROVIDER_KEY, driverConfiguration: {} }],
  });
  const discovery = await provider.discover({ instanceId, workingDirectory });
  if (discovery.kind !== 'available') {
    await host.dispose();
    throw new Error(JSON.stringify(discovery.reason));
  }
  const selection = {
    ...sourcePolicy, model, permissionMode: 'default', effort: 'low', tools: [],
    disallowedTools: ['WebSearch', 'WebFetch'], persistSession: false, autoMemoryEnabled: false,
  } as const;
  const prepared = provider.prepare({
    discovery, sessionId, selection, requireBeforeInput: ['effort', 'permissionMode'], expiresAtMs: Date.now() + 60_000,
  });
  if (prepared.kind !== 'ready') {
    await host.dispose();
    throw new Error(JSON.stringify(prepared.reason));
  }
  const { launch } = prepared;
  try {
    assert.deepEqual(launch.proposal.selection, selection);
    assert.deepEqual(await cli.inputs(), []);
    // In an application this handle is returned only after the operator accepts this exact proposal.
    approval = launch.approval;
    const opening = host.openSession({ instanceId, sessionId, cwd: workingDirectory, configuration: launch.configuration });
    if (applied === 'low') {
      const session = await opening;
      try {
        const turn = await session.run({
          parts: [{ type: 'text', text: 'Complete the local fixture.' }], interactionMode: launch.interactionMode,
        });
        assert.equal(turn.outcome, 'completed');
      } finally {
        await session.close();
      }
    } else {
      await assert.rejects(opening);
    }
  } finally {
    await host.dispose();
  }
  const json = JSON.stringify(launch.receipt());
  for (const value of [marker, root, 'Complete the local fixture.']) assert.equal(json.includes(value), false);
  const receipt = parseClaudeCodeControlReceipt(JSON.parse(json));
  const messages = await cli.inputs();
  assert.equal(receipt.cleanup, 'confirmed');
  assert.equal(messages.length, applied === 'low' ? 1 : 0);
  if (applied === 'low') {
    assert.equal(receipt.terminal, 'completed');
    assert.equal(receipt.invalidation, undefined);
    assert.equal(receipt.fields.find(entry => entry.field === 'model')?.outcome, 'matched');
    assert.equal(receipt.ids.sessionId, messages[0]?.session_id);
    assert.equal(receipt.ids.requestId, messages[0]?.uuid);
  } else {
    assert.equal(receipt.send, 'refused');
    assert.equal(receipt.fields.find(field => field.field === 'effort')?.outcome, 'mismatch');
  }
  return { receipt, report: { prompts: messages.length, send: receipt.send, cleanup: receipt.cleanup } };
}
