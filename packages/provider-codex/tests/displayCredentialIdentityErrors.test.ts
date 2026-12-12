import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentEnvironmentId, parseAgentProviderConversationId, parseAgentProviderHistoryAnchor, parseAgentSessionId, parseAgentTurnId } from '@agen-ai/agent-protocol';

import type { CodexAppServerInboundMessage } from '../src/node/protocol.js';
import { codexSessionInput } from './support/codexHarness.js';
import { laterNamed } from './support/credentialLateNamed.js';
import { PLANTED_CREDENTIALS, plantedIn, withPlantingInstance } from './support/displayPlanting.js';
import { piece, scriptedTurn } from './support/displayScriptedTurns.js';
import { readEventsUntil, readOutputsEnd } from './support/providerExecutionReader.js';
import { codexTestConfiguration } from './support/testConfiguration.js';

test('an error cause built before a credential was learned is guarded when it leaves the provider', async () => {
  const secret = 'late-error-cause-literal-123';
  const nested = new Error(`Nested failure: ${secret}`);
  const cause = new Error(`Opening failure: ${secret}`, { cause: { records: [nested, secret] } });
  const failure = new Error('Session home acquisition failed.', { cause });
  const instance = laterNamed({ sessionHome: async () => { throw failure; } }, secret);
  await withPlantingInstance(instance.input, async (codex) => {
    assert.equal(nested.message, `Nested failure: ${secret}`);
    await instance.learn(codex, 'configuration');
    await assert.rejects(async () => codex.instance.adapter.createSession(codexSessionInput(codex)), (caught: unknown) => {
      assert.equal(caught, failure);
      assert.equal(failure.cause, cause);
      assert.equal(cause.message, 'Opening failure: [REDACTED]');
      assert.deepEqual(cause.cause, { records: [nested, '[REDACTED]'] });
      assert.equal(nested.message, 'Nested failure: [REDACTED]');
      assert.ok(!nested.stack?.includes(secret));
      return true;
    });
  });
});

test('a generated resource preserves its application-owned producer turn id', async () => {
  const secret = 'tailcredential0123456789abcdef';
  const turnId = parseAgentTurnId(`app-image-${secret}`);
  const turn = scriptedTurn([piece('item/completed', { item: {
    id: 'bounded-image', type: 'imageGeneration', status: 'failed', revisedPrompt: 'Draw a square', failure: { type: 'other' },
  } })]);
  await withPlantingInstance({ extraSecretValues: [secret], turnsByPrompt: { image: turn } }, async (codex) => {
    const session = await codex.instance.adapter.createSession(codexSessionInput(codex));
    try {
      const execution = session.startTurn({ turnId, interactionMode: 'default', parts: [{ type: 'text', text: 'image' }] });
      const events = await readEventsUntil(execution.outputs, (event) => event.type === 'turn.completed', 'the completed turn');
      await readOutputsEnd(execution.outputs);
      const event = events.find(({ type }) => type === 'resource.updated');
      assert.equal(event?.type, 'resource.updated');
      const { resource } = event.payload;
      assert.deepEqual(resource.producer, { kind: 'turn', turnId });
      assert.equal(session.generatedResources.kind, 'supported');
      const inspected = await session.generatedResources.getGeneratedResource({ resourceId: resource.resourceId });
      assert.deepEqual(inspected.descriptor.producer, resource.producer);
    } finally {
      await session.close({ reason: 'other' });
    }
  });
});

test('an optional media type is omitted only on a whole-value match and reported', async () => {
  const secret = 'zqzq-private';
  const nativeType = `application/${secret}`;
  for (const value of [secret, nativeType]) {
    await withPlantingInstance({
      extraSecretValues: [value],
      answers: { 'mcpServerStatus/list': (request) => ({
        id: request.id, result: { nextCursor: null, data: [{
          name: 'Docs', authStatus: 'unsupported', runtimeStatus: 'ready', tools: {}, resourceTemplates: [],
          resources: [{ name: 'Guide', uri: 'docs://guide', mimeType: nativeType }],
        }] },
      }) },
    }, async (codex) => {
      const { environment } = codex.instance;
      assert.ok(environment.kind !== 'unsupported');
      const snapshot = await environment.readEnvironment({
        environmentId: parseAgentEnvironmentId('credential-media-type'), configuration: codexTestConfiguration(),
        workingDirectory: codex.workingDirectory, signal: new AbortController().signal,
      });
      assert.equal(snapshot.integrations.kind, 'available');
      const integration = snapshot.integrations.catalog.integrations[0];
      assert.equal(integration?.kind, 'mcp');
      const whole = value === nativeType;
      const resource = integration.servers[0]?.resources[0];
      assert.equal(resource?.name, 'Guide');
      assert.equal(resource?.mediaType, whole ? undefined : nativeType);
      const notices = codex.callbacks.filter((entry) =>
        (entry as { reasonCode?: string } | null)?.reasonCode === 'codex_credential_media_type_omitted');
      assert.deepEqual(notices, whole
        ? [{ reasonCode: 'codex_credential_media_type_omitted', exitCode: null, signal: null, stderrBytes: 0 }] : []);
    });
  }
});

test('an optional provider reference equal to a credential is omitted and warned without withholding its turn', async () => {
  const secret = 'item-private-secret';
  const item = { id: secret, type: 'agentMessage', text: 'Done.' };
  const turn = scriptedTurn([piece('item/completed', { item })]);
  for (const all of [false, true]) {
    const extraSecretValues = all ? [secret, 'thread-scripted-1', 'turn-display-1'] : [secret];
    await withPlantingInstance({ turnsByPrompt: { run: turn }, extraSecretValues }, async (codex) => {
      const session = await codex.instance.adapter.createSession(codexSessionInput(codex));
      try {
        const execution = session.startTurn({ turnId: parseAgentTurnId('app-optional-ref'), interactionMode: 'default', parts: [{ type: 'text', text: 'run' }] });
        const events = await readEventsUntil(execution.outputs, (event) => event.type === 'turn.completed', 'the completed turn');
        await readOutputsEnd(execution.outputs);
        const completion = events.findIndex((event) => event.type === 'item.completed');
        assert.ok(completion > 0);
        const warning = events[completion - 1];
        assert.ok(warning?.type === 'runtime.warning');
        assert.equal(warning.payload.code, 'codex_credential_optional_reference_omitted');
        assert.deepEqual(warning.payload.context?.operation?.split(', ').sort(), all ? ['conversationId', 'itemId', 'turnId'] : ['itemId']);
        assert.ok(!JSON.stringify(warning).includes(secret));
        assert.equal(events[completion]?.providerRefs?.itemId, undefined);
        if (all) assert.equal(events[completion]?.providerRefs, undefined);
        else assert.equal(events[completion]?.providerRefs?.conversationId, 'thread-scripted-1');
        assert.equal(events.at(-1)?.type, 'turn.completed');
      } finally {
        await session.close({ reason: 'other' });
      }
    });
  }
});

test('a failure quoting a Codex identity that holds a credential reaches the application with the credential replaced', async () => {
  const turn = { id: `turn-${PLANTED_CREDENTIALS.literalBearer}`, status: 'completed' };
  const threadRead = (request: { id: string | number }) =>
    ({ id: request.id, result: { thread: { id: 'thread-source', sessionId: 'session-source', forkedFromId: null, turns: [turn, turn] } } }) as CodexAppServerInboundMessage;
  await withPlantingInstance({ answers: { 'thread/read': threadRead } }, async (codex) => {
    const branching = codex.instance.adapter.branching;
    assert.equal(branching.kind, 'through_turn');
    if (branching.kind !== 'through_turn') return;
    const failure = await Promise.resolve(branching.branchSession({
      ...codexSessionInput(codex),
      source: {
        sessionId: parseAgentSessionId('codex-planting-source'),
        binding: { conversationId: parseAgentProviderConversationId('thread-source') },
        throughTurn: { turnId: parseAgentTurnId('codex-planting-source-turn'), historyAnchor: parseAgentProviderHistoryAnchor('turn-source') },
      },
    })).then(() => assert.fail('The branch opened.'), (error: unknown) => error);

    assert.ok(failure instanceof Error);
    assert.equal(failure.message, 'Codex thread history contains duplicate turn id turn-[REDACTED].');
    assert.deepEqual(plantedIn([failure, ...codex.callbacks]), []);
  });
});
