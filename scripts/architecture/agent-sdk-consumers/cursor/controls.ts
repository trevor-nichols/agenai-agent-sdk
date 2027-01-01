// ------------------------------------------------------------------------------------------------
//                controls.ts - One approved Cursor Local run through public host and provider exports
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import { AgentHostCleanupError, createAgentHost } from '@agen-ai/agent-host';
import { parseAgentInstanceId, parseAgentSessionId, type AgentStructuredOutputRequest } from '@agen-ai/agent-protocol';
import { CURSOR_PROVIDER_KEY, parseCursorControlReceipt, type CursorControlReceipt } from '@agen-ai/provider-cursor';
import {
  createCursorControlledProvider, type CursorControlledProviderOptions, type CursorControlRequestContext,
} from '@agen-ai/provider-cursor/node';
import { createScriptedCursorSdk } from '@agen-ai/provider-cursor/testing';

type StructuredRun = {
  answer: { title: string };
  checkSend: (local: unknown, options: unknown) => Promise<void>;
};

export function cursorFixture(version: string, adverse = false, structured?: StructuredRun) {
  const teamId = 42;
  // An inert per-test marker lets the offline SDK check scoping without consulting a login.
  const marker = randomUUID();
  const suffix = structured ? 'structured' : adverse ? 'conflict' : 'controls';
  const agentId = 'agent-' + suffix;
  const id = 'run-' + suffix;
  const requestId = 'request-' + suffix;
  const model = { id: structured ? 'gpt-fixture-5' : 'orbit-5', maxMode: true, params: [
    { id: 'context', value: '500k' }, { id: 'reasoning_effort', value: 'xhigh' }, { id: 'fast', value: 'false' },
  ] };
  const resultModel = adverse ? { ...model, id: 'other-model' } : model;
  const sdk = createScriptedCursorSdk({
    origin: 'synthetic', version, agentId, rows: [],
    result: {
      id, requestId, status: 'finished', model: resultModel,
      ...(structured && { result: 'Different final text', structuredOutput: structured.answer }),
    },
  }, { nativeCatalog: true });
  let scopedReads = 0;
  const loadSdk: NonNullable<CursorControlledProviderOptions['sdk']> = async () => ({
    ...sdk,
    ...(structured && { RUN_LIMIT_REACHED_CODE: 'run_limit_reached' as const }),
    Cursor: { models: { async list(options) {
      assert.equal(options?.teamId, teamId);
      assert.equal(options.apiKey, marker);
      scopedReads++;
      const rows = await sdk.Cursor.models.list(options);
      return structured ? rows.map(row => row.id === 'orbit-5' ? { ...row, id: model.id } : row) : rows;
    } } },
    Agent: { ...sdk.Agent, async create(options) {
      for (const field of ['signal', 'limits', 'outputSchema']) assert.ok(!Object.hasOwn(options, field));
      const agent = await sdk.Agent.create(options);
      return {
        ...agent, model,
        async send(message, sendOptions) {
          if (structured) await structured.checkSend(options.local, sendOptions);
          else {
            for (const field of ['signal', 'limits', 'outputSchema']) assert.ok(!Object.hasOwn(sendOptions ?? {}, field));
            for (const field of ['onToolApproval', 'onMcpElicitation']) assert.ok(!Object.hasOwn(options.local ?? {}, field));
          }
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

// Both peers compile this consumer. Inspect optional 1.7 fields only on the explicitly opted-in run.
function record(value: unknown): asserts value is Record<string, unknown> {
  assert.ok(value && typeof value === 'object' && !Array.isArray(value));
}

export function structuredCursorFixture(version: string) {
  const text = 'Plan the private scripted task.';
  const answer = { title: 'private-cursor-answer' };
  const description = 'private-cursor-schema';
  const output = {
    kind: 'json_schema', schema: {
      type: 'object', properties: { title: { type: 'string', description } }, required: ['title'], additionalProperties: false,
    },
  } satisfies AgentStructuredOutputRequest;
  const limits = { maxSteps: 8, maxOutputTokens: 4096 };
  const runOptions = { ...limits, abortOnCancel: true, toolApproval: 'host', mcpElicitation: 'host' } as const;
  const read = { kind: 'read', path: '/private/example-read' } as const;
  const challenge = {
    mode: 'url', serverName: 'private-example-server', toolCallId: 'private-call', elicitationId: 'private-challenge',
    url: 'https://example.invalid/private', host: 'example.invalid', message: 'Private fixture challenge',
  } as const;
  const requests = new Set<string>();
  function observe(context: CursorControlRequestContext) {
    assert.equal(context.scope, 'unknown');
    assert.equal(context.signal.aborted, false);
    assert.ok(context.requestId && !requests.has(context.requestId));
    requests.add(context.requestId);
  }
  const fixture = cursorFixture(version, false, {
    answer,
    async checkSend(local, send) {
      record(local);
      record(send);
      assert.ok(isDeepStrictEqual(send.limits, limits));
      assert.ok(isDeepStrictEqual(send.outputSchema, output.schema));
      assert.ok(send.signal instanceof AbortSignal && !send.signal.aborted);
      assert.ok(typeof local.onToolApproval === 'function' && typeof local.onMcpElicitation === 'function');
      // Use the application handlers on Local, with no per-send override. This does not run a tool or open a URL.
      assert.ok(!Object.hasOwn(send.local ?? {}, 'onToolApproval') && !Object.hasOwn(send.local ?? {}, 'onMcpElicitation'));
      const [approval, elicitation] = await Promise.all([
        local.onToolApproval({ ...read }, { signal: send.signal }), local.onMcpElicitation({ ...challenge }),
      ]);
      assert.deepEqual(approval, { kind: 'approved' });
      assert.deepEqual(elicitation, { action: 'cancel' });
    },
  });
  const options = {
    version: 1, cursorTeamId: fixture.teamId, credentials: { apiKey: fixture.marker }, sdk: fixture.loadSdk,
    readAuthority: () => 'approved-cursor-run',
    async onToolApproval(request, context) {
      observe(context);
      assert.ok(isDeepStrictEqual(request, read));
      return { requestId: context.requestId, kind: 'approved' };
    },
    async onMcpElicitation(request, context) {
      observe(context);
      assert.ok(isDeepStrictEqual(request, challenge));
      return { requestId: context.requestId, action: 'cancel' };
    },
  } satisfies Omit<CursorControlledProviderOptions, 'readApproval'>;
  return {
    options, model: fixture.model, runOptions, text, output,
    review(proposal: unknown, request: AgentStructuredOutputRequest | undefined) {
      assert.ok(request && Object.isFrozen(request.schema) && isDeepStrictEqual(request, output));
      assert.ok(!JSON.stringify(proposal).includes(description));
      assert.equal(fixture.sdk.calls.create.length, 0);
    },
    verify(receipt: CursorControlReceipt, result: unknown, workingDirectory: string) {
      assert.equal(requests.size, 2);
      assert.ok(isDeepStrictEqual(result, { kind: 'json', value: answer }));
      const { calls } = fixture.sdk;
      assert.equal(calls.create.length, 1);
      assert.equal(calls.send.length, 1);
      assert.equal(calls.send[0]?.mode, 'plan');
      assert.ok(!JSON.stringify(calls.send[0]?.message).includes(description));
      assert.deepEqual(calls.close, [fixture.agentId]);
      assert.deepEqual(receipt.ids, { sessionId: fixture.agentId, runId: fixture.id, requestId: fixture.requestId });
      const saved = JSON.stringify(receipt);
      for (const value of [fixture.marker, text, description, answer.title, read.path, workingDirectory,
        challenge.serverName, challenge.host, challenge.message, challenge.toolCallId, challenge.elicitationId, ...requests]) {
        assert.equal(saved.includes(value), false);
      }
      return parseCursorControlReceipt(JSON.parse(saved));
    },
  };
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
