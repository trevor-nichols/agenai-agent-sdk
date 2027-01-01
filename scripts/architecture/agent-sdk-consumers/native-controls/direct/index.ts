// ------------------------------------------------------------------------------------------------
//                index.ts - Execute each public example against its installed scripted peer
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { AgentHostCleanupError } from '@agen-ai/agent-host';
import { parseAgentInstanceId, parseAgentSessionId } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';
import { parseClaudeCodeControlReceipt } from '@agen-ai/provider-claude-code';
import { createClaudeCodeControlledProvider } from '@agen-ai/provider-claude-code/node';
import { parseCodexControlReceipt } from '@agen-ai/provider-codex';
import { createCodexControlledProvider } from '@agen-ai/provider-codex/node';
import { parseCursorControlReceipt } from '@agen-ai/provider-cursor';
import { createCursorControlledProvider } from '@agen-ai/provider-cursor/node';
import { parseGrokBuildControlReceipt } from '@agen-ai/provider-grok-build';
import { createGrokBuildControlledProvider } from '@agen-ai/provider-grok-build/node';
import type { ControlProposal, ControlReceipt } from '@agen-ai/provider-kit';

import { runClaudeCodeExample } from '../examples/native-controls/claude-code.js';
import { runCodexExample } from '../examples/native-controls/codex.js';
import { runCursorExample } from '../examples/native-controls/cursor.js';
import { runGrokBuildExample } from '../examples/native-controls/grok-build.js';
import { cursorFixture } from '../cursor/controls.js';
import { claudeFixture } from '../provider-claude-code/controls.js';
import { createWorkspacePeer, freshHomeConfig } from '../provider-codex/example/peer.js';
import { grokFixture } from '../provider-grok-build/controls.js';
import { verifyGrokOpening } from './grok-build.js';
import { runDirect } from './registry.js';

async function example<P extends string>(root: string, provider: P) {
  const home = join(root, provider);
  const state = join(home, 'state');
  const workingDirectory = join(home, 'project');
  await mkdir(workingDirectory, { recursive: true });
  await mkdir(state, { mode: 0o700 });
  const scope = {
    instanceId: parseAgentInstanceId('example-' + provider), sessionId: parseAgentSessionId(randomUUID()), workingDirectory,
  };
  const text = 'Complete one scripted task.';
  const receipts: ControlReceipt[] = [];
  let revision: string | undefined;
  let terminals = 0;

  return {
    state, home, workingDirectory,
    readAuthority: () => 'scripted-account-revision',
    session: {
      ...scope, text,
      handlers: {
        async onRequest() { throw new Error('Unexpected turn request in a scripted host example'); },
        onOutput(output: AgentProviderOutput) {
          if (output.kind === 'event' && output.event.type === 'turn.completed') terminals++;
        },
      },
      record(receipt: ControlReceipt<P>) { receipts.push(receipt); },
      async review(proposal: ControlProposal<P, unknown, string>) {
        assert.equal(revision, undefined);
        assert.equal(proposal.provider, provider);
        assert.deepEqual(proposal.scope, scope);
        assert.ok(Object.isFrozen(proposal) && Object.isFrozen(proposal.selection));
        revision = proposal.revision;
        return true;
      },
    },
    check(
      result: { outcome: string; beforeClose: ControlReceipt; cleanupErrors: readonly unknown[] },
      parse: (receipt: unknown) => ControlReceipt, adverse = false,
    ) {
      assert.equal(result.outcome, 'completed');
      assert.equal(terminals, 1);
      assert.equal(receipts.length, 1);
      const json = JSON.stringify(receipts[0]);
      for (const value of [root, text]) assert.equal(json.includes(value), false);
      const final = parse(JSON.parse(json));
      assert.equal(final.proposalRevision, revision);
      assert.equal(final.terminal, 'completed');
      assert.equal(final.send, 'settled');
      if (adverse) {
        assert.equal(final.cleanup, 'owed');
        assert.equal(final.invalidation?.code, 'mismatch');
        assert.equal(result.cleanupErrors.length, 2);
        for (const error of result.cleanupErrors) assert.ok(error instanceof AgentHostCleanupError);
      } else {
        assert.equal(final.cleanup, 'confirmed');
        assert.equal(final.invalidation, undefined);
        assert.deepEqual(result.cleanupErrors, []);
      }
      assert.equal(result.beforeClose.cleanup, 'pending');
      assert.equal(result.beforeClose.proposalRevision, final.proposalRevision);
      assert.deepEqual(result.beforeClose.ids, final.ids);
      assert.ok(result.beforeClose.revision < final.revision);
      for (const entry of final.fields.filter(field => field.required)) {
        assert.equal(entry.outcome, adverse && entry.field === 'model' ? 'mismatch' : 'matched');
      }
    },
  };
}

export async function verifyExamples(root: string, version: string) {
  const cases: string[] = [];
  const registryRoot = join(root, 'registry');
  for (const direct of [false, true]) {
    const { home, state, readAuthority, session, check } = await example(direct ? registryRoot : root, 'codex');
    const peer = createWorkspacePeer('fresh');
    await writeFile(join(state, 'config.toml'), freshHomeConfig, { flag: 'wx', mode: 0o600 });
    const options = { readAuthority, homePath: state, env: { HOME: home }, binaryPath: join(home, 'synthetic-codex'), spawn: peer.spawn };
    const choice = { model: 'gpt-5.6-luna', reasoningEffort: 'low' };
    const result = direct ? await runDirect(session,
      readApproval => createCodexControlledProvider({ ...options, version: 1, readApproval }),
      { ...choice, access: { kind: 'sandbox', mode: 'workspace-write' }, approvalPolicy: 'on-request', approvalsReviewer: 'user' },
      ['model', 'access', 'approvalPolicy', 'approvalsReviewer'], { catalogWorkingDirectory: session.workingDirectory },
    ) : await runCodexExample({ ...session, ...choice, options });
    check(result, parseCodexControlReceipt);
    assert.equal(peer.tasks().length, 1);
    assert.equal(peer.openings()[0]?.sandbox, 'workspace-write');
    assert.deepEqual(peer.configWrites(), []);
    assert.ok(peer.closed());
    if (direct) cases.push('native-controls-direct-codex');
  }
  for (const scenario of ['host', 'unconfirmed', 'direct']) {
    const adverse = scenario === 'unconfirmed';
    const { session, check, readAuthority } = await example(join(root, scenario), 'cursor_sdk');
    const { model, loadSdk, teamId, marker, sdk, agentId } = cursorFixture(version, adverse);
    const create: Parameters<typeof runCursorExample>[0]['create'] = readApproval => createCursorControlledProvider({
      version: 1, credentials: { apiKey: marker }, cursorTeamId: teamId, readAuthority, readApproval, sdk: loadSdk,
    });
    const result = scenario === 'direct'
      ? await runDirect(session, create, { model, mode: 'plan' }, ['model'])
      : await runCursorExample({
        ...session, model: model.id, create,
        chooseVariant: row => row.variants.find(item => item.isMaxMode && item.params.some(pair => pair.value === 'xhigh')),
      });
    check(result, parseCursorControlReceipt, adverse);
    assert.deepEqual(sdk.calls.create[0]?.model, model);
    assert.equal(sdk.calls.send.length, 1);
    assert.deepEqual(sdk.calls.close, [agentId]);
    if (scenario === 'direct') cases.push('native-controls-direct-cursor');
  }
  for (const direct of [false, true]) {
    const { home, state, readAuthority, session, check } = await example(direct ? registryRoot : root, 'claude_code');
    const cli = await claudeFixture(home, 'low');
    const options = {
      readAuthority, credentials: { apiKey: randomUUID() }, configDir: state, pathToClaudeCodeExecutable: cli.command,
      env: { HOME: home, PATH: dirname(process.execPath) },
      sourcePolicy: { settingSources: [], strictMcpConfig: true, mcpServers: 'empty' },
    } as const;
    const choice = { model: 'claude-fixture-1', effort: 'low' };
    const result = direct ? await runDirect(session,
      readApproval => createClaudeCodeControlledProvider({ ...options, version: 1, readApproval }),
      { ...choice, ...options.sourcePolicy, permissionMode: 'default' }, ['effort', 'permissionMode'],
    ) : await runClaudeCodeExample({ ...session, ...choice, options });
    check(result, parseClaudeCodeControlReceipt);
    assert.equal((await cli.inputs()).length, 1);
    if (direct) cases.push('native-controls-direct-claude-code');
  }
  for (const scenario of ['host', 'assigned-host', 'assigned-direct']) {
    const assigned = scenario !== 'host';
    const { home, state, workingDirectory, readAuthority, session, check } = await example(join(root, scenario), 'grok_build');
    const cli = await grokFixture(home, assigned ? 'xai.api_key' : 'cached_token', workingDirectory, { assigned });
    const options = {
      readAuthority, credentials: assigned ? { apiKey: randomUUID() } : 'harness-login' as const,
      ...(assigned && { sessionIdentity: 'provider-assigned' as const }), homePath: state, binaryPath: cli.binaryPath,
      env: { HOME: home }, clientInfo: { name: 'example', version: '1.0.0' }, processFactory: cli.processFactory,
    };
    const model = 'grok-code';
    const effortId = 'effort-low';
    const result = scenario === 'assigned-direct' ? await runDirect(session,
      readApproval => createGrokBuildControlledProvider({ ...options, version: 1, readApproval }),
      { sessionIdentity: 'provider-assigned', model, effort: effortId }, ['sessionIdentity', 'model', 'samplingModel', 'effort'],
    ) : await runGrokBuildExample({ ...session, model, effortId, options });
    check(result, parseGrokBuildControlReceipt);
    if (assigned) cli.verifyAssigned(result.beforeClose, session.sessionId);
    assert.equal(cli.received.filter(frame => frame.method === 'session/prompt').length, 1);
    assert.deepEqual(cli.closed, cli.opened);
  }
  await verifyGrokOpening(root);
  cases.push('native-controls-direct-grok-build');
  return cases;
}
