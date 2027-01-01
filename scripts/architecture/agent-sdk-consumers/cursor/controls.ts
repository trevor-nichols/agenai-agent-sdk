// ------------------------------------------------------------------------------------------------
//                controls.ts - One approved Cursor Local run through public host and provider exports
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

import { AgentHostCleanupError, createAgentHost } from '@agen-ai/agent-host';
import { parseAgentInstanceId, parseAgentSessionId } from '@agen-ai/agent-protocol';
import { CURSOR_PROVIDER_KEY, parseCursorControlReceipt } from '@agen-ai/provider-cursor';
import { createCursorControlledProvider, type CursorControlledProviderOptions } from '@agen-ai/provider-cursor/node';
import { createScriptedCursorSdk } from '@agen-ai/provider-cursor/testing';

export function cursorFixture(version: string, adverse = false) {
  const teamId = 42;
  // An inert per-test marker lets the offline SDK check scoping without consulting a login.
  const marker = randomUUID();
  const agentId = adverse ? 'agent-conflict' : 'agent-controls';
  const id = adverse ? 'run-conflict' : 'run-controls';
  const requestId = adverse ? 'request-conflict' : 'request-controls';
  const model = { id: 'orbit-5', maxMode: true, params: [
    { id: 'context', value: '500k' }, { id: 'reasoning_effort', value: 'xhigh' }, { id: 'fast', value: 'false' },
  ] };
  const resultModel = adverse ? { ...model, id: 'other-model' } : model;
  const sdk = createScriptedCursorSdk({
    origin: 'synthetic', version, agentId, rows: [], result: { id, requestId, status: 'finished', model: resultModel },
  }, { nativeCatalog: true });
  let scopedReads = 0;
  const loadSdk: NonNullable<CursorControlledProviderOptions['sdk']> = async () => ({
    ...sdk,
    Cursor: { models: { async list(options) {
      assert.equal(options?.teamId, teamId);
      assert.equal(options.apiKey, marker);
      scopedReads++;
      return sdk.Cursor.models.list(options);
    } } },
    Agent: { ...sdk.Agent, async create(options) {
      const agent = await sdk.Agent.create(options);
      return {
        ...agent, model,
        async send(message, sendOptions) {
          return { ...await agent.send(message, sendOptions), agentId, id, requestId, model };
        },
        async [Symbol.asyncDispose]() {
          await agent[Symbol.asyncDispose]();
          if (adverse) throw new Error('Local fixture lost the release acknowledgement.');
        },
      };
    } },
  });
  return { sdk, model, marker, teamId, loadSdk, agentId, id, requestId, reads: () => scopedReads };
}

export async function verifyControls(workingDirectory: string, version: string, adverse = false) {
  const instanceId = parseAgentInstanceId('cursor-controlled');
  const sessionId = parseAgentSessionId(adverse ? 'conflict-session' : 'approved-session');
  const { sdk, model, teamId, marker, agentId, id, requestId, loadSdk, reads } = cursorFixture(version, adverse);
  let approval: ReturnType<CursorControlledProviderOptions['readApproval']> = null;
  const provider = createCursorControlledProvider({
    version: 1, cursorTeamId: teamId, credentials: { apiKey: marker },
    readAuthority: () => 'fixture-account-revision',
    readApproval: (scope) => scope.instanceId === instanceId && scope.sessionId === sessionId
      && scope.workingDirectory === workingDirectory ? approval : null,
    sdk: loadSdk,
  });
  const host = await createAgentHost({
    drivers: [provider.driver], instances: [{ providerKey: CURSOR_PROVIDER_KEY, instanceId, driverConfiguration: {} }],
  });
  async function run() {
    const discovery = await provider.discover({ instanceId, workingDirectory });
    assert.equal(discovery.kind, 'available');
    assert.ok(discovery.menu.models.filter(item => item.aliases.includes('lumen')).length >= 2);
    const row = discovery.menu.models.find(item => item.id === model.id);
    assert.ok(row);
    const effort = row.parameters.find(item => item.id === 'reasoning_effort');
    assert.ok(effort?.values.some(item => item.value === 'low'));
    const variant = row.variants.find(item => item.isMaxMode && item.params.some(pair => pair.value === 'xhigh'));
    assert.ok(variant);
    const input = { discovery, sessionId, expiresAtMs: Date.now() + 60_000, requireBeforeInput: ['model'] } as const;

    // Low effort is advertised, but absent from every 500k tuple.
    const invalid = variant.params.map(pair => pair.id === 'reasoning_effort' ? { ...pair, value: 'low' } : pair);
    const rejected = provider.prepare({ ...input, selection: { model: { id: model.id, maxMode: true, params: invalid } } });
    assert.equal(rejected.kind, 'rejected');
    assert.equal(rejected.reason.code, 'unsupported');
    assert.equal(rejected.reason.field, 'model');
    const refused = parseCursorControlReceipt(JSON.parse(JSON.stringify(rejected.receipt)));
    assert.equal(refused.send, 'refused');
    assert.deepEqual(refused.ids, {});
    assert.equal(sdk.calls.create.length, 0);
    assert.equal(sdk.calls.send.length, 0);

    const selection = {
      model: { id: model.id, maxMode: true, params: variant.params },
      mode: 'plan', settingSources: ['user', 'team'], autoReview: false, enableAgentRetries: false,
    } as const;
    const result = provider.prepare({ ...input, selection });
    assert.equal(result.kind, 'ready');
    const { launch } = result;
    // In an application, present this exact proposal and store its handle only after consent.
    assert.deepEqual(launch.proposal.scope, { instanceId, sessionId, workingDirectory });
    assert.deepEqual(launch.proposal.selection, selection);
    approval = launch.approval;
    const session = await host.openSession({ instanceId, sessionId, cwd: workingDirectory, configuration: launch.configuration });
    const turn = await session.run({
      parts: [{ type: 'text', text: 'Plan the scripted change.' }], interactionMode: launch.interactionMode,
    });
    assert.equal(turn.outcome, 'completed');
    if (adverse) {
      assert.equal(launch.receipt().terminal, 'completed');
      assert.equal(launch.receipt().invalidation?.code, 'mismatch');
      await assert.rejects(session.close(), AgentHostCleanupError);
    } else await session.close();
    assert.ok(reads() >= 3);
    assert.equal(sdk.calls.create.length, 1);
    const [created] = sdk.calls.create;
    assert.ok(created?.local);
    assert.equal(created.teamId, teamId);
    assert.equal(created.apiKey, marker);
    assert.deepEqual(created.model, model);
    assert.equal(created.local.cwd, workingDirectory);
    assert.deepEqual(created.local.settingSources, selection.settingSources);
    assert.equal(created.local.autoReview, false);
    assert.equal(created.local.enableAgentRetries, false);
    assert.equal(sdk.calls.send.length, 1);
    assert.equal(sdk.calls.send[0]?.mode, 'plan');
    return { launch, refused };
  }

  // The host owns the instance. Read the final cleanup state only after disposal.
  const { launch, refused } = await run().finally(async () => {
    if (adverse) await assert.rejects(host.dispose(), AgentHostCleanupError);
    else await host.dispose();
  });
  assert.deepEqual(sdk.calls.close, [agentId]);
  const receipt = launch.receipt();
  const saved = JSON.stringify(receipt);
  assert.ok(!saved.includes(marker) && !saved.includes(workingDirectory));
  const replay = parseCursorControlReceipt(JSON.parse(saved));
  assert.deepEqual(replay, receipt);
  assert.equal(replay.proposalRevision, launch.proposal.revision);
  assert.deepEqual(replay.ids, { sessionId: agentId, runId: id, requestId });
  assert.equal(replay.send, 'settled');
  assert.equal(replay.terminal, 'completed');
  assert.equal(replay.cleanup, adverse ? 'owed' : 'confirmed');
  assert.equal(replay.fields.find(field => field.field === 'model')?.outcome, adverse ? 'mismatch' : 'matched');
  assert.equal(replay.fields.find(field => field.field === 'mode')?.outcome, 'unavailable');
  return {
    receipts: { refused, completed: replay },
    report: { refused: true, creates: sdk.calls.create.length, sends: sdk.calls.send.length, replay: replay.terminal },
  };
}
