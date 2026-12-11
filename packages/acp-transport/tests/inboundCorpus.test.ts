// ------------------------------------------------------------------------------------------------
//                inboundCorpus.test.ts - Forward-compatibility matrix over recorded Grok ACP traffic
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AcpRemoteError, createAcpExtensionRegistry, type AcpAdditiveInbound, type AcpExtensionDefinition, type AcpJsonValue } from '../src/index.js';
import { createAcpTestHarness, INITIALIZE_PARAMS, withTestDeadline, type AcpTestHarness } from './harness.js';

import { discriminators, examples, fieldPaths, readObject, replace, type Example, type Path } from './fixtures/inboundCorpus.js';

const answerId = 'exact-native-continue';
const sessionId = 'corpus-session';
const knownDelta = {
  jsonrpc: '2.0', method: 'session/update',
  params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'still live' } } },
};

function responseParams(method: string): AcpJsonValue {
  switch (method) {
    case 'initialize': return INITIALIZE_PARAMS;
    case 'session/new': return { cwd: '/workspace', mcpServers: [] };
    case 'session/load': return { sessionId, cwd: '/workspace', mcpServers: [] };
    case 'session/set_config_option': return { sessionId, configId: 'reasoning_effort', value: 'high' };
    default: return { sessionId, prompt: [{ type: 'text', text: 'Continue' }] };
  }
}

async function startRequest(harness: AcpTestHarness, method: string) {
  const pending = harness.client.request(method, responseParams(method));
  // The wire assertion can fail before we reach the correlated response assertion.
  void pending.catch(() => {});
  const outbound = await withTestDeadline(harness.nextOutbound(), 500);
  assert.equal(outbound.method, method);
  return { id: outbound.id, pending };
}

function sendPermission(harness: AcpTestHarness, id: string): void {
  harness.send({
    jsonrpc: '2.0', id, method: 'session/request_permission',
    params: {
      sessionId, toolCall: { toolCallId: 'live-tool', kind: 'execute' },
      options: [{ optionId: 'sample-rejection', name: 'Reject', kind: 'reject_once' },
        { optionId: answerId, name: 'Continue', kind: 'allow_once' }],
    },
  });
}

test('Grok ACP opt-in preserves a known delta, approval and second prompt for each recorded additive position', async (t) => {
  const counts = { fields: 0, variants: 0, methods: 0, envelopes: 0 };
  const observations = new Set<AcpAdditiveInbound>();
  const diagnosticKinds: AcpAdditiveInbound[] = [];
  let fatal: Error | undefined;
  let deltas = 0;
  let lastUpdate: unknown;
  let lastMenu: unknown;
  const corpus = [...examples()];
  const extensionMethods = new Map<string, AcpExtensionDefinition>();
  const extensionReplies = {
    '_x.ai/ask_user_question': () => ({ outcome: 'accepted', answers: {} }),
    '_x.ai/exit_plan_mode': () => ({ outcome: 'approved' }),
  };
  for (const { method, kind } of corpus) {
    if (!method.startsWith('_')) continue;
    const direction = kind === 'reverse' ? 'inbound_request' : kind === 'response' ? 'outbound_request' : 'inbound_notification';
    extensionMethods.set(method, { method, direction, validateParams: (params) => typeof readObject(params).sessionId === 'string',
      validateResult: (result) => direction === 'outbound_request' || typeof readObject(result).outcome === 'string', safelyIgnorable: true });
  }
  const harness = createAcpTestHarness({
    extensions: createAcpExtensionRegistry([...extensionMethods.values()]),
    unknownExtensionPolicy: 'standard',
    additiveInboundMessages: { onAccepted: (kind) => { observations.add(kind); diagnosticKinds.push(kind); } },
    onFatalError(error) { fatal = error; },
    limits: { maxNotificationsPerWindow: 20_000 },
    notificationHandlers: {
      'session/update': ({ params }) => {
        lastUpdate = params;
        if (readObject(readObject(readObject(params).update).content).text === 'still live') deltas += 1;
      },
    },
    reverseRequestHandlers: {
      ...extensionReplies,
      'session/request_permission': ({ params }) => {
        const options = readObject(params).options;
        assert.ok(Array.isArray(options) && options.length > 0);
        lastMenu = options;
        const selected = readObject(options.at(-1)).optionId;
        assert.equal(typeof selected, 'string');
        return { outcome: { outcome: 'selected', optionId: selected as string } };
      },
    },
  });
  t.after(() => harness.client.dispose());

  async function verify(example: Example, field: Path, category: keyof typeof counts): Promise<void> {
    counts[category] += 1;
    const context = `${example.kind} ${example.method} ${field.join('.')}`;
    const value = category === 'methods' || category === 'envelopes' ? example.value : replace(example.value, field);
    const extra = category === 'envelopes' ? { futureEnvelope: { marker: true } } : {};
    const method = category === 'methods'
      ? field[0] === '$/' ? '$/future_corpus_method' : example.method.startsWith('_') ? '_x.ai/future_corpus_method' : 'session/future_corpus_method'
      : example.method;
    try {
      const entered = await startRequest(harness, 'session/prompt');
      const diagnosticStart = diagnosticKinds.length;
      if (example.kind === 'response' || example.kind === 'error') {
        const response = example.kind === 'response' && method === 'session/prompt' ? entered : await startRequest(harness, method);
        harness.send({ jsonrpc: '2.0', id: response.id, ...extra, ...(example.kind === 'error' ? { error: value } : { result: value }) });
        if (example.kind === 'error') await assert.rejects(response.pending, (error: unknown) => {
          assert.ok(error instanceof AcpRemoteError);
          const expected = readObject(value);
          assert.deepEqual([error.code, error.remoteMessage, error.data], [expected.code, expected.message, expected.data]);
          return true;
        });
        else assert.deepEqual(await response.pending, value);
      } else if (example.kind === 'reverse') {
        harness.send({ jsonrpc: '2.0', id: 'native-variant', method, params: value, ...extra });
        if (fatal) throw fatal;
        const reply = await withTestDeadline(harness.nextOutbound(), 500);
        assert.equal(reply.id, 'native-variant');
        if (category === 'methods') assert.equal(readObject(reply.error).code, -32601);
        else if (method === 'session/request_permission') {
          const menu = readObject(value).options as unknown[];
          assert.deepEqual(lastMenu, menu);
          assert.deepEqual(reply.result, { outcome: { outcome: 'selected', optionId: readObject(menu.at(-1)).optionId } });
        }
        else assert.equal(readObject(reply.result).outcome,
          extensionReplies[method as keyof typeof extensionReplies]().outcome);
      } else {
        lastUpdate = undefined;
        harness.send({ jsonrpc: '2.0', method, params: value, ...extra });
        if (fatal) throw fatal;
        if (method === 'session/update' && field.join('.') !== 'update.sessionUpdate') assert.deepEqual(lastUpdate, value);
      }
      const prior = deltas;
      if (category === 'envelopes') assert.deepEqual(diagnosticKinds.slice(diagnosticStart), ['envelope_field']);
      if (field[0] === '$/') {
        assert.deepEqual(diagnosticKinds.slice(diagnosticStart),
          [example.kind === 'reverse' ? 'reverse_method' : 'notification_method']);
      }
      harness.send(knownDelta);
      sendPermission(harness, 'known-approval');
      const approval = await withTestDeadline(harness.nextOutbound(), 500);
      assert.deepEqual(approval.result, { outcome: { outcome: 'selected', optionId: answerId } });
      assert.deepEqual((lastMenu as unknown[]).map((option) => readObject(option).optionId), ['sample-rejection', answerId]);
      assert.equal(deltas, prior + 1);
      if (example.kind !== 'response' || method !== 'session/prompt') {
        harness.send({ jsonrpc: '2.0', id: entered.id, result: { stopReason: 'end_turn' } });
      }
      await entered.pending;
      const next = await startRequest(harness, 'session/prompt');
      harness.send({ jsonrpc: '2.0', id: next.id, result: { stopReason: 'end_turn' } });
      assert.deepEqual(await next.pending, { stopReason: 'end_turn' });
    } catch (cause) {
      throw new Error(`Additive ACP case failed for ${context}`, { cause });
    }
  }

  const methods = new Set<string>();
  for (const example of corpus) {
    for (const path of fieldPaths(example.value)) await verify(example, path, 'fields');
    for (const path of discriminators(example)) await verify(example, path, 'variants');
    await verify(example, [], 'envelopes');
    if ((example.kind === 'notification' || example.kind === 'reverse') && !methods.has(example.method)) {
      methods.add(example.method);
      await verify(example, [], 'methods');
    }
  }
  for (const kind of ['notification', 'reverse'] as const) {
    const example = corpus.find((candidate) => candidate.kind === kind);
    assert.ok(example);
    await verify(example, ['$/'], 'methods');
  }
  assert.ok(counts.fields > 150);
  assert.ok(counts.variants > 50);
  assert.equal(counts.methods, 8);
  assert.equal(counts.envelopes, corpus.length);
  assert.deepEqual([...observations].sort(), [
    'envelope_field', 'notification_method', 'notification_variant', 'prompt_stop_reason', 'response_variant',
    'reverse_method', 'reverse_request_variant',
  ]);
  t.diagnostic(JSON.stringify(counts));
});
