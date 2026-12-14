// ------------------------------------------------------------------------------------------------
//                runSelectionProtection.test.ts - Guard the complete Cursor terminal attachment
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { AGENT_PROVIDER_EVIDENCE_BYTES_LIMIT, type AgentProviderOutput } from '@agen-ai/agent-runtime';
import { CURSOR_RUN_SELECTION_SOURCE, parseCursorRunSelection, type CursorRunSelection } from '@agen-ai/provider-cursor';
import { createCursorCollaboration } from '../src/node/collaboration.js';
import { createCursorCredentialGuard } from '../src/node/credentials.js';
import { createCursorDisplay } from '../src/node/display.js';
import type { CursorProviderDiagnostic, CursorProviderOptions, CursorSdkModule } from '../src/node/index.js';
import { createCursorIngress } from '../src/node/ingress.js';
import { createCursorNative } from '../src/node/native.js';
import { createCursorPublication } from '../src/node/publication.js';
import { startCursorRun } from '../src/node/turn.js';
import { createScriptedCursorSdk } from '../src/testing/index.js';
import { collect, events, open, sessionInput, turn } from './support.js';
import { marketplaceFixture } from './support/mcpFixtures.js';

const marker = 'fixture-private-selection-78319';
const protectedReport = { kind: 'unavailable', reason: 'protected' };
const candidate = {
  kind: 'reported', source: 'handle_and_result', agentId: 'agent-primary', runId: 'run-primary', requestId: 'request-primary',
  model: { id: 'model-primary', params: [{ id: 'speed', value: 'normal' }, { id: 'variant', value: 'extended' }], maxMode: false },
} satisfies CursorRunSelection;

function terminal(outputs: readonly AgentProviderOutput[], outcome: 'completed' | 'failed' | 'canceled') {
  const last = outputs.at(-1);
  assert(last?.kind === 'event' && last.event.type === 'turn.completed');
  assert.equal(last.event.payload.outcome, outcome);
  assert.deepEqual(last.event.payload.structuredOutput, { kind: 'not_requested' });
  assert.equal(events(outputs).filter((event) => event.type === 'turn.completed').length, 1);
  assert(!outputs.slice(0, -1).some((row) => row.kind === 'event' && row.evidence?.source === CURSOR_RUN_SELECTION_SOURCE));
  assert(last.evidence, 'the terminal must carry a selection report');
  return parseCursorRunSelection(last.evidence);
}

type Replay = {
  options?: CursorProviderOptions;
  status?: 'finished' | 'error' | 'cancelled';
  workingDirectory?: string;
  beforeResult?: () => Promise<void>;
  delayReader?: boolean;
};

async function replay(selection: typeof candidate, {
  options, status = 'finished', workingDirectory = sessionInput.workingDirectory, beforeResult, delayReader,
}: Replay = {}) {
  const { agentId, runId: id, requestId, model } = selection;
  // Keep native references out of independent stream events. The binding still owns its original ID.
  // An unrelated extension exercises the shape diagnostic alongside the selection.
  const result = { id, requestId, model, status, result: 'Native reply.', fixtureExtension: true,
    ...(status === 'error' ? { error: { message: 'Native failure.' } } : {}) };
  const native = createScriptedCursorSdk({ origin: 'synthetic-selection', version: '1.4.2', agentId, rows: [], result });
  const settled = Promise.withResolvers<void>();
  const sdk: CursorSdkModule = {
    ...native, Agent: { async create(input) {
      const agent = await native.Agent.create(input);
      return { ...agent, async send(message, callbacks) {
        const run = await agent.send(message, callbacks);
        return { ...run, agentId, id, requestId, model, async wait() {
          const value = await run.wait();
          await beforeResult?.();
          settled.resolve();
          return value;
        } };
      } };
    } },
  };
  const diagnostics: CursorProviderDiagnostic[] = [];
  const { registry, instance } = await open({ settingSources: [], ...options, sdk: async () => sdk,
    onDiagnostic(entry) { diagnostics.push(entry); } });
  const outputs: AgentProviderOutput[] = [];
  try {
    const session = await instance.adapter.createSession({ ...sessionInput, workingDirectory });
    assert.equal(session.binding.conversationId, agentId);
    for await (const output of session.startTurn(turn).outputs) {
      outputs.push(output);
      if (delayReader && outputs.length === 1) {
        // The first pull starts the turn. Let wait settle and the final frames accumulate before pulling again.
        await settled.promise;
        await setImmediate();
      }
    }
    assert.equal(await session.close({ reason: 'idle' }), undefined);
  } finally {
    assert.equal(await registry.dispose(), undefined);
  }
  assert.equal(native.calls.send.length, 1);
  assert.deepEqual(native.calls.close, [agentId]);
  assert(diagnostics.some((entry) => entry.reasonCode === 'cursor_native_field_unknown'
    && entry.fieldPath === 'runResult.fixtureExtension'));
  assert(!JSON.stringify({ outputs, diagnostics }).includes(marker), 'selection marker escaped in output or diagnostics');
  return outputs;
}

const fields = {
  agentId: (row, value) => { row.agentId = value; },
  runId: (row, value) => { row.runId = value; },
  requestId: (row, value) => { row.requestId = value; },
  modelId: (row, value) => { row.model.id = value; },
  parameterId: (row, value) => { row.model.params[1]!.id = value; },
  parameterValue: (row, value) => { row.model.params[1]!.value = value; },
} satisfies Record<string, (row: typeof candidate, value: string) => void>;

for (const credentialDiscovery of ['ambient', 'declared-only'] as const) {
  const options = { credentialDiscovery, extraSecretValues: [marker] };
  for (const [field, replace] of Object.entries(fields)) {
    for (const [form, value] of [['exact', marker], ['embedded', `prefix-${marker}-suffix`]] as const) {
      test(`${credentialDiscovery} suppresses a selection with an ${form} declared value in ${field}`, async () => {
        const row = structuredClone(candidate);
        replace(row, value);
        const seen: string[] = [];
        const outputs = await replay(row, { options: { ...options, displayPolicy(input) { seen.push(input); return input; } } });
        assert(!seen.join('').includes(marker), 'display policy received the protected marker');
        assert.deepEqual(terminal(outputs, 'completed'), protectedReport);
      });
    }
  }

  for (const status of ['error', 'cancelled'] as const) {
    test(`${credentialDiscovery} preserves native ${status} when selection publication is unsafe`, async () => {
      const row = structuredClone(candidate);
      fields.parameterValue(row, `before-${marker}-after`);
      const outputs = await replay(row, { options, status });
      const errors = events(outputs).flatMap((event) => event.type === 'runtime.error' ? [event.payload.error.message] : []);
      assert.deepEqual(errors, status === 'error' ? ['Native failure.'] : []);
      assert.deepEqual(terminal(outputs, status === 'error' ? 'failed' : 'canceled'), protectedReport);
    });
  }

  test(`${credentialDiscovery} keeps the native selection outside display policy`, async () => {
    const seen: string[] = [];
    const outputs = await replay(candidate, { options: { ...options, displayPolicy(value) {
      seen.push(value);
      return 'Rewritten.';
    } } });
    const text = events(outputs).flatMap((event) => event.type === 'content.delta' ? [event.payload.delta] : []);
    assert.equal(text.join(''), 'Rewritten.');
    assert(seen.includes('Native reply.'));
    const { agentId, runId, requestId, model } = candidate;
    for (const value of [agentId, runId, requestId, model.id, ...model.params.flatMap((pair) => [pair.id, pair.value])]) {
      assert(!seen.some((input) => input.includes(value)), 'display policy received native selection data');
    }
    assert.deepEqual(terminal(outputs, 'completed'), candidate);
  });
}

test('default discovery rechecks the selection after the post-execution plugin read', async (t) => {
  const { workspace, install } = await marketplaceFixture(t);
  const row = structuredClone(candidate);
  fields.parameterValue(row, `before-${marker}-after`);
  // No deltas or messages trigger an earlier read. Only the refresh after wait can discover this value.
  const outputs = await replay(row, { options: { settingSources: ['plugins'] }, workingDirectory: workspace,
    beforeResult: () => install('selection', marker) });
  assert.deepEqual(terminal(outputs, 'completed'), protectedReport);
});

test('a failed protection check yields only a protected report and preserves native success', async () => {
  const diagnostics: CursorProviderDiagnostic[] = [];
  const options = { onDiagnostic(entry: CursorProviderDiagnostic) { diagnostics.push(entry); } };
  const guard = createCursorCredentialGuard({ kind: 'stored_login', inheritedApiKey: undefined }, options);
  const display = createCursorDisplay(guard, options);
  const check = display.unchangedNativeValue;
  let checked = false;
  display.unchangedNativeValue = (value) => {
    if (value !== candidate.model.id) return check(value);
    checked = true;
    throw new Error(marker);
  };
  const native = createCursorNative(options, display);
  const collaboration = createCursorCollaboration(display);
  const ingress = createCursorIngress();
  const { agentId, runId: id, requestId, model } = candidate;
  try {
    const execution = startCursorRun({
      sessionId: sessionInput.sessionId, turnId: turn.turnId, cwd: sessionInput.workingDirectory,
      manual: false, expectedAgentId: agentId, display, native, collaboration, ingress,
      async start() {
        return { agentId, id, requestId, model, async *stream() {}, async cancel() {},
          async wait() { return { id, requestId, model, status: 'finished' }; } };
      },
    });
    const outputs = await collect(execution.outputs);
    assert.equal(await execution.done, 'completed');
    assert(checked);
    assert(!JSON.stringify({ outputs, diagnostics }).includes(marker));
    assert.deepEqual(terminal(outputs, 'completed'), protectedReport);
  } finally {
    await ingress.close();
    collaboration.close();
    native.release();
    guard.release();
  }
});

function fullBudgetSelection() {
  const row = structuredClone(candidate);
  const pair = row.model.params[1]!;
  pair.value = '雪"\\';
  pair.value += 'x'.repeat(AGENT_PROVIDER_EVIDENCE_BYTES_LIMIT - Buffer.byteLength(JSON.stringify(row)));
  return row;
}

test('a delayed reader drains one full-budget terminal through a one-item, one-byte queue', { timeout: 5_000 }, async () => {
  const row = fullBudgetSelection();
  const outputs = await replay(row, { options: { credentialDiscovery: 'declared-only',
    limits: { maximumQueuedItems: 1, maximumQueuedBytes: 1 } }, delayReader: true });
  assert.deepEqual(events(outputs).map((event) => event.type),
    ['turn.started', 'item.started', 'content.delta', 'item.completed', 'usage.observed', 'turn.completed']);
  const selection = terminal(outputs, 'completed');
  assert.equal(Buffer.byteLength(JSON.stringify(selection)), AGENT_PROVIDER_EVIDENCE_BYTES_LIMIT);
  assert.deepEqual(selection, row);
});

test('one byte over the evidence budget preserves completion with a reason alone', async () => {
  const row = fullBudgetSelection();
  row.model.params[1]!.value += 'x';
  const outputs = await replay(row);
  assert.deepEqual(terminal(outputs, 'completed'), { kind: 'unavailable', reason: 'limit' });
});

test('runtime truncation replaces the attachment before a single terminal is enqueued', async () => {
  const guard = createCursorCredentialGuard({ kind: 'stored_login', inheritedApiKey: undefined }, {});
  try {
    const publication = createCursorPublication({ sessionId: sessionInput.sessionId, turnId: turn.turnId },
      createCursorDisplay(guard, {}), { items: 1, bytes: 1 }, () => assert.fail('Unexpected relaxed order'));
    // Bypass collector admission to exercise the final normalization check independently.
    const selection = fullBudgetSelection();
    selection.model.id += 'x';
    publication.finish(() => 'completed', () => publication.terminal(
      { outcome: 'completed', structuredOutput: { kind: 'not_requested' } }, selection));
    const output = await publication.next();
    assert(!output.done);
    assert.deepEqual(terminal([output.value], 'completed'), { kind: 'unavailable', reason: 'limit' });
    assert.equal((await publication.next()).done, true);
  } finally { guard.release(); }
});
