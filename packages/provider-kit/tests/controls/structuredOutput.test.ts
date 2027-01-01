// ------------------------------------------------------------------------------------------------
//                structuredOutput.test.ts - Controlled schema admission through the driver and registry
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import test, { type TestContext } from 'node:test';

import {
  AGENT_OUTPUT_SCHEMA_PROFILE, AGENT_PROTOCOL_VERSION, parseAgentCapabilities, parseAgentSessionId, parseAgentTurnId,
  type AgentStructuredOutputRequest, type AgentStructuredOutputResult,
} from '@agen-ai/agent-protocol';
import {
  createAgentEventOutput, createAgentProviderRegistry, type AgentProviderCreateSessionInput, type AgentProviderStartTurnInput,
  type AgentProviderTurnExecution,
} from '@agen-ai/agent-runtime';
import { createFakeAgentProvider } from '@agen-ai/agent-runtime/testing';

import type { ControlApproval } from '../../src/index.js';
import { buildControlConfiguration, createControlledProvider } from '../../src/node/index.js';

const sessionId = parseAgentSessionId('task-session');
const turnId = parseAgentTurnId('task-turn');
const otherId = parseAgentTurnId('other-turn');
const task = { turnId, interactionMode: 'default', parts: [{ type: 'text', text: 'One Task' }] } as const;
const workingDirectory = realpathSync(process.cwd());
const valid = { kind: 'json', value: { title: 'private-value' } } as const;
function request(description = 'private-schema') {
  return { kind: 'json_schema', schema: { type: 'object', properties: { title: { type: 'string', description } },
    required: ['title'], additionalProperties: false } } satisfies AgentStructuredOutputRequest;
}

type Scope = 'session' | 'turn';
interface Options {
  registry?: boolean;
  native?: Scope | 'unsupported';
  maxSchemaBytes?: number;
  maxOutputBytes?: number;
  writer?: 'wrong-turn' | 'changed' | 'omitted' | 'unreserved' | 'wrong-query' | 'no-query' | 'bypass';
  terminal?: 'foreign' | 'duplicate';
  onCleanup?: () => void;
  result?: AgentStructuredOutputResult;
}

async function fixture(t: TestContext, optIn?: Scope, options: Options = {}) {
  const fake = createFakeAgentProvider();
  const { instanceId, providerKey } = fake.definition;
  let approved: ControlApproval<'example'> | null = null;
  const captured: { open?: AgentProviderCreateSessionInput; turn?: AgentProviderStartTurnInput; writes: number;
    wire?: AgentStructuredOutputRequest; beforeReserve?: () => void; onConsent?: () => void } = { writes: 0 };
  const api = createControlledProvider<'example', {}, {}, 'enabled'>({
    version: 1, readAuthority: () => 'revision', readApproval() { captured.onConsent?.(); return approved; },
  }, {
    providerKey, schema: {
      provider: 'example', fields: { enabled: { scope: 'turn', earliest: 'during_run', destinations: ['fixture'],
        sources: ['read'], accepts: value => typeof value === 'boolean' } },
    },
    async materialize(definition, current) {
      const raw = await fake.driver.materialize(definition);
      const catalog = await raw.configuration!.listConfiguration();
      const native = options.native ?? optIn ?? 'turn';
      const capabilities = parseAgentCapabilities({ ...raw.capabilities, turns: { ...raw.capabilities.turns,
        structuredOutput: native === 'unsupported' ? { kind: 'unsupported' } : {
          kind: 'supported', mechanism: 'native', schemaProfile: AGENT_OUTPUT_SCHEMA_PROFILE, scope: native,
          maxSchemaBytes: options.maxSchemaBytes ?? 1024, maxOutputBytes: options.maxOutputBytes ?? 256, resume: false, branch: false,
        } } });
      return {
        ...(optIn && { structuredOutput: optIn }),
        instance: { ...raw, capabilities, adapter: { ...raw.adapter, async createSession(open) {
          captured.open = open;
          const control = current();
          if (open.output && options.writer !== 'no-query') {
            control.checkSessionOutput?.(options.writer === 'wrong-query' ? request('changed') : open.output);
          }
          const session = await raw.adapter.createSession(open);
          return { ...session, startTurn(turn) {
            captured.turn = turn;
            const actual = turn.output ?? open.output;
            const output = options.writer === 'changed' ? request('changed') : captured.wire ?? actual;
            captured.beforeReserve?.();
            if (options.writer === 'bypass') control.observer.dispatch();
            else if (options.writer !== 'unreserved') {
              control.reserveSend(undefined, output && options.writer !== 'omitted'
                ? { output, turnId: options.writer === 'wrong-turn' ? otherId : turn.turnId } : undefined);
              captured.writes++;
            }
            async function* outputs() {
              const base = { protocolVersion: AGENT_PROTOCOL_VERSION, sessionId, turnId, occurredAt: '2027-01-01T00:00:00.000Z' };
              const terminal = createAgentEventOutput({
                ...base, turnId: options.terminal === 'foreign' ? otherId : turnId, type: 'turn.completed',
                payload: { outcome: 'completed', reason: '{"title":"text-only"}',
                  structuredOutput: options.result ?? (actual ? valid : { kind: 'not_requested' }) },
              });
              try {
                yield createAgentEventOutput({ ...base, type: 'turn.started', payload: {} });
              } finally {
                if (options.onCleanup) {
                  yield terminal;
                  options.onCleanup();
                }
              }
              yield terminal;
              if (options.terminal === 'duplicate') yield terminal;
            }
            return { turnId, outputs: outputs(), resolveRequest() { throw new Error('Unexpected request'); } };
          } };
        } } },
        async discover() { return { menu: {}, runtime: { version: '1', route: 'fixture' } }; },
        prepare() { return { catalog, sessionConfiguration: buildControlConfiguration(catalog, {}), fields: {}, interactionMode: 'default' }; },
      };
    },
  });
  const registry = options.registry ? await createAgentProviderRegistry({ drivers: [api.driver], definitions: [fake.definition] }) : undefined;
  const instance = registry?.requireInstance(instanceId) ?? await api.driver.materialize(fake.definition);
  t.after(() => registry ? registry.dispose() : instance.dispose());
  const discovery = await api.discover({ instanceId, workingDirectory });
  assert.equal(discovery.kind, 'available');
  const choice = { discovery, sessionId, selection: {}, expiresAtMs: Date.now() + 60_000 };
  function prepare(output?: AgentStructuredOutputRequest) {
    const result = api.prepare({ ...choice, ...(output && { output }) });
    assert.equal(result.kind, 'ready');
    const { launch } = result;
    approved = launch.approval;
    const open = { sessionId, workingDirectory, configuration: launch.sessionConfiguration, onBindingCreated() {} };
    return { launch, open, create: () => instance.adapter.createSession({ ...open, ...(optIn === 'session' && output && { output }) }) };
  }
  return { prepare, api, choice, instance, captured, fake };
}

async function result(execution: AgentProviderTurnExecution) {
  let terminal: AgentStructuredOutputResult | undefined;
  for await (const output of execution.outputs) {
    if (output.kind === 'event' && output.event.type === 'turn.completed') terminal = output.event.payload.structuredOutput;
  }
  return terminal;
}

for (const scope of ['session', 'turn'] as const) {
  test(`registry admits the exact approved ${scope} request once and keeps it out of portable records`, async t => {
    const { prepare, captured, instance } = await fixture(t, scope, { registry: true });
    const original = request();
    const { launch, open } = prepare(original);
    original.schema.properties.title.description = 'changed';
    const approved = launch.readOutput!();
    assert.deepEqual(approved, request());
    assert.ok(Object.isFrozen(approved.schema.properties.title));
    assert.equal(launch.proposal.structuredOutput, scope);
    assert.doesNotMatch(JSON.stringify(launch), /private-schema/u);
    const session = await instance.adapter.createSession({ ...open, ...(scope === 'session' && { output: approved }) });
    const execution = session.startTurn({ ...task, ...(scope === 'turn' && { output: approved }) });
    assert.deepEqual(await result(execution), valid);
    assert.equal(captured.open?.output, scope === 'session' ? approved : undefined);
    assert.equal(captured.turn?.output, scope === 'turn' ? approved : undefined);
    assert.deepEqual(captured.turn?.parts, task.parts);
    assert.equal(captured.writes, 1);
    assert.equal(launch.receipt().send, 'settled');
    assert.doesNotMatch(JSON.stringify(launch.receipt()), /private-schema|private-value|text-only/u);
    await session.close({});
  });
}

test('provider opt-in and matching native support are both mandatory, and ordinary Tasks remain ordinary', async t => {
  for (const [optIn, native] of [[undefined, 'turn'], ['session', 'turn'], ['turn', 'unsupported']] as const) {
    const { instance, api, choice, prepare } = await fixture(t, optIn, { native });
    assert.equal(instance.capabilities.turns.structuredOutput.kind, 'unsupported');
    const rejected = api.prepare({ ...choice, output: request() });
    assert.equal(rejected.kind, 'rejected');
    assert.equal(rejected.reason.code, 'unsupported');
    assert.doesNotMatch(JSON.stringify(rejected), /private-schema/u);
    const { launch, create } = prepare();
    assert.equal('readOutput' in launch, false);
    assert.equal('structuredOutput' in launch.proposal, false);
    const session = await create();
    assert.deepEqual(await result(session.startTurn(task)), { kind: 'not_requested' });
    await session.close({});
  }
});

test('reject malformed, accessor-backed and over-limit requests before native opening', async t => {
  const { api, choice, captured } = await fixture(t, 'turn');
  let reads = 0;
  const accessor = Object.defineProperty(request(), 'schema', { get() { reads++; return request().schema; } });
  const malformed = { ...request(), extra: true };
  const invalid = request();
  invalid.schema.required.pop();
  for (const output of [accessor, malformed, invalid, request('x'.repeat(1024))]) {
    const rejected = api.prepare({ ...choice, output });
    assert.equal(rejected.kind, 'rejected');
    assert.equal(rejected.reason.code, 'invalid');
  }
  assert.equal(reads, 0);
  assert.equal(captured.open, undefined);
  const limited = await fixture(t, 'turn', { maxOutputBytes: 5 });
  assert.equal(limited.api.prepare({ ...limited.choice, output: request() }).kind, 'rejected');
});

test('an ordinary approval never authorizes a schema on an opted-in instance', async t => {
  const { prepare, captured } = await fixture(t, 'turn');
  const { create, launch } = prepare();
  const session = await create();
  assert.throws(() => session.startTurn({ ...task, output: request() }), /unsupported/u);
  assert.throws(() => session.startTurn(task), /reused/u);
  assert.equal(captured.turn, undefined);
  assert.equal(launch.receipt().send, 'refused');
});

test('opening and turn scope cannot be interchanged or overridden, even with an explicit undefined', async t => {
  for (const scope of ['turn', 'session'] as const) {
    const { instance, prepare, captured } = await fixture(t, scope);
    const { open } = prepare(request());
    await assert.rejects(async () => instance.adapter.createSession({ ...open, ...(scope === 'turn' && { output: request() }) }),
      /mismatch|unsupported/u);
    assert.equal(captured.open, undefined);
    const other = await fixture(t, scope);
    const session = await other.prepare(request()).create();
    const override = scope === 'session' ? Object.assign({}, task, { output: undefined }) : task;
    assert.throws(() => session.startTurn(override), /mismatch|unsupported/u);
    assert.equal(other.captured.turn, undefined);
  }
});

test('a changed description alone invalidates the prepared schema at either scope', async t => {
  for (const scope of ['turn', 'session'] as const) {
    const { prepare, captured } = await fixture(t, scope);
    const output = request();
    const { create } = prepare(output);
    output.schema.properties.title.description = 'changed';
    if (scope === 'session') await assert.rejects(async () => create(), /mismatch/u);
    else {
      const session = await create();
      assert.throws(() => session.startTurn({ ...task, output }), /mismatch/u);
    }
    assert.equal(captured.writes, 0);
  }
});

test('the session writer must confirm the actual query schema or the opening closes before publication', async t => {
  for (const writer of ['wrong-query', 'no-query'] as const) {
    const { prepare, captured, fake } = await fixture(t, 'session', { writer });
    const { create, launch } = prepare(request());
    await assert.rejects(async () => create(), /mismatch|incomplete/u);
    assert.equal(launch.receipt().send, 'refused');
    assert.equal(captured.writes, 0);
    if (writer === 'no-query') assert.equal(fake.snapshot().closeCounts[sessionId], 1);
  }
});

test('reservation verifies turn and actual schema after synchronous consent and cannot use the observer as a shortcut', async t => {
  for (const writer of ['changed', 'wrong-turn', 'omitted', 'bypass'] as const) {
    const { prepare, captured } = await fixture(t, 'turn', { writer });
    const { create } = prepare(request());
    const session = await create();
    assert.throws(() => session.startTurn({ ...task, output: request() }), /mismatch/u);
    assert.equal(captured.writes, 0);
  }
});

test('revocation and disposal during a structured dispatch block the writer and preserve cleanup', async t => {
  for (const action of ['revoke', 'dispose'] as const) {
    const { prepare, instance, captured } = await fixture(t, 'turn');
    const { create, launch } = prepare(request());
    const session = await create();
    captured.beforeReserve = () => {
      captured.onConsent = () => {
        if (action === 'revoke') launch.revoke();
        else void instance.dispose();
      };
    };
    assert.throws(() => session.startTurn({ ...task, output: request() }), /canceled/u);
    assert.equal(captured.writes, 0);
    await instance.dispose();
    assert.equal(launch.receipt().cleanup, 'confirmed');
  }
});

test('mismatch, oversized output and native failures preserve their taxonomy without parsing prose or retrying', async t => {
  const cases = [
    [{ kind: 'json', value: { title: 7 } }, 'schema_mismatch'],
    [{ kind: 'json', value: { title: 'x'.repeat(300) } }, 'output_limit_exceeded'],
    [{ kind: 'unavailable', reason: 'native_retries_exhausted' }, 'native_retries_exhausted'],
    [{ kind: 'unavailable', reason: 'missing_output' }, 'missing_output'],
  ] as const;
  for (const [native, reason] of cases) {
    const { prepare, captured } = await fixture(t, 'turn', { result: native });
    const { create } = prepare(request());
    const session = await create();
    const turn = { ...task, output: request() };
    const output = await result(session.startTurn(turn));
    assert.equal(output?.kind, 'unavailable');
    assert.equal(output.reason, reason);
    assert.throws(() => session.startTurn({ ...turn, turnId: otherId }), /reused/u);
    assert.equal(captured.writes, 1);
    assert.deepEqual(captured.turn?.parts, task.parts);
  }
});

test('missing contract, foreign identity, second terminal or unreserved success cannot complete a structured Task', async t => {
  for (const options of [{ result: { kind: 'not_requested' } }, { terminal: 'foreign' }, { terminal: 'duplicate' },
    { writer: 'unreserved' }] as const) {
    const { prepare, captured } = await fixture(t, 'turn', options);
    const { create, launch } = prepare(request());
    const session = await create();
    await assert.rejects(result(session.startTurn({ ...task, output: request() })), /mismatch|incomplete/u);
    assert.ok(launch.receipt().send !== 'settled' || launch.receipt().invalidation);
    assert.ok(captured.writes <= 1);
  }
});

test('abandonment finishes the same generator without exposing a terminal yielded during cleanup', async t => {
  for (const method of ['return', 'throw']) {
    let cleanups = 0;
    const { prepare } = await fixture(t, 'turn', {
      result: { kind: 'json', value: { title: 1 } }, onCleanup() { cleanups++; },
    });
    const { launch, create } = prepare(request());
    const session = await create();
    const reader = session.startTurn({ ...task, output: request() }).outputs[Symbol.asyncIterator]();
    assert.equal((await reader.next()).done, false);
    if (method === 'return') {
      assert.deepEqual(await reader.return!(), { done: true, value: undefined });
    } else {
      const failure = new Error('abandoned');
      await assert.rejects(reader.throw!(failure), error => error === failure);
    }
    assert.equal(cleanups, 1);
    assert.deepEqual(await reader.next(), { done: true, value: undefined });
    assert.equal(launch.receipt().terminal, undefined);
    assert.equal(launch.receipt().send, 'uncertain');
  }
});

test('a failed cleanup can be retried on the abandoned reader without reopening publication', async t => {
  const failure = new Error('cleanup failed');
  const { prepare, captured } = await fixture(t, 'turn', { onCleanup() { throw failure; } });
  const { launch, create } = prepare(request());
  const session = await create();
  const reader = session.startTurn({ ...task, output: request() }).outputs[Symbol.asyncIterator]();
  assert.equal((await reader.next()).done, false);
  const close = reader.return!();
  const join = reader.return!();
  await Promise.all([close, join].map(attempt => assert.rejects(attempt, error => error === failure)));
  assert.deepEqual(await reader.next(), { done: true, value: undefined });
  assert.deepEqual(await reader.return!(), { done: true, value: undefined });
  assert.equal(launch.receipt().send, 'uncertain');
  assert.equal(captured.writes, 1);
});

test('a direct caller cannot replace its request with an accessor at either boundary', async t => {
  let reads = 0;
  const descriptor = { enumerable: true, get() { reads++; return request(); } };
  for (const scope of ['session', 'turn'] as const) {
    const { instance, prepare, captured } = await fixture(t, scope);
    const { open, create } = prepare(request());
    if (scope === 'session') await assert.rejects(async () => instance.adapter.createSession(Object.defineProperty(open, 'output', descriptor)), /invalid/u);
    else {
      const session = await create();
      assert.throws(() => session.startTurn(Object.defineProperty({ ...task }, 'output', descriptor)), /invalid/u);
    }
    assert.equal(captured.writes, 0);
  }
  assert.equal(reads, 0);
});

test('a writer schema changed by the last consent callback cannot dispatch', async t => {
  const { prepare, captured } = await fixture(t, 'turn');
  const { create, launch } = prepare(request());
  const session = await create();
  const wire = request();
  captured.wire = wire;
  captured.beforeReserve = () => {
    captured.onConsent = () => { wire.schema.properties.title.description = 'private-late-change'; };
  };
  assert.throws(() => session.startTurn({ ...task, output: request() }), /mismatch/u);
  assert.equal(captured.writes, 0);
  assert.equal(launch.receipt().refusal?.code, 'mismatch');
  assert.doesNotMatch(JSON.stringify(launch.receipt()), /private-late-change/u);
});
