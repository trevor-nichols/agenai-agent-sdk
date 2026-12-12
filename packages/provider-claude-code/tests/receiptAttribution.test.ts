import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setImmediate as flush } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import { parseAgentSessionId, parseAgentTurnId } from '@agen-ai/agent-protocol';
import type { ClaudeCodeDiagnostic } from '../src/node/diagnostics.js';
import { createClaudeCodeRuntime } from '../src/node/session/runtime.js';
import { createClaudeCodeSessionPorts } from '../src/node/session/ports.js';

type Frame = Record<string, any>;
const recording = JSON.parse(readFileSync('fixtures/claude-code-2.1.328/sdk/native-turn.json', 'utf8'));
const init = recording.events.find(({ message }: { message?: Frame }) => message?.type === 'system' && message.subtype === 'init').message;
const result = recording.events.find(({ message }: { message?: Frame }) => message?.type === 'result').message;
const model = { value: init.model, displayName: 'Recorded model', description: 'Recorded from 2.1.328' };
const parts = [{ type: 'text' as const, text: 'Review receipt attribution.' }];

async function selectModel(session: ReturnType<typeof createClaudeCodeSessionPorts>) {
  const configuration = session.configuration;
  assert.equal(configuration.kind, 'selectable');
  const catalog = await configuration.listConfiguration();
  const field = catalog.fields.find(({ key }) => key === 'model');
  assert.equal(field?.fieldKind, 'single_select');
  const option = field.options.find(({ optionId }) => optionId !== 'claude-default');
  assert.ok(option);
  return configuration.applyConfigurationSelection({ selection: {
    key: field.key, expectedCatalogRevision: catalog.revision, expectedFieldRevision: field.revision,
    value: { fieldKind: 'single_select', optionId: option.optionId },
  } });
}

function fixture(t: TestContext, control: Record<string, unknown> = {}) {
  const pending: Frame[] = [];
  const diagnostics: ClaudeCodeDiagnostic[] = [];
  const receipts = new Map<string, Promise<any>[]>();
  const stdin: Frame[] = [];
  let wake = Promise.withResolvers<void>();
  let exited = false;
  const exit = Promise.withResolvers<void>();
  const query = {
    async *[Symbol.asyncIterator]() {
      while (!exited || pending.length) {
        if (!pending.length) { await wake.promise; wake = Promise.withResolvers<void>(); }
        while (pending.length) yield pending.shift()!;
      }
    },
  };
  const sessionId = parseAgentSessionId('receipt-attribution');
  const runtime = createClaudeCodeRuntime({
    sessionId, nativeSessionId: init.session_id, cwd: process.env.TMPDIR!, fresh: true, usageOrigin: () => 'unknown',
    structuredOutput: false, diagnostics: { harnessLogs: [], onDiagnostic: (entry) => diagnostics.push(entry) }, reporter: { fail() {}, finish() {} } as never, now: () => new Date(),
    bypassPermissionsAvailable: false, permissionModes: ['default'], interruptGraceMs: 100,
    owe: (name, promise) => { receipts.set(name, [...receipts.get(name) ?? [], promise]); },
  });
  function end() { exited = true; exit.resolve(); wake.resolve(); }
  runtime.attach({
    query,
    control,
    input: { push: (message: Frame) => stdin.push(message) },
    initialization: { raw: {}, models: [model], capabilities: new Set(), permissionMode: 'default' },
    close: async () => { end(); return true; },
    exited: () => exit.promise,
    owed: () => false,
  } as never);
  t.after(async () => { end(); await runtime.close(); });
  const feed = (message: Frame) => { pending.push(message); wake.resolve(); };
  const readReceipt = (name: string, position = 0) => {
    const saved = receipts.get(name)?.[position];
    assert.ok(saved, `expected ${name} receipt #${position}`);
    return saved;
  };
  const observeReceipt = (promise: Promise<any>) => Promise.race([promise.then((receipt) => receipt.kind), flush('still owed')]);
  const start = async (id: string) => {
    const reader = runtime.startTurn({ turnId: parseAgentTurnId(id), interactionMode: 'default', parts } as never).outputs[Symbol.asyncIterator]();
    const first = await reader.next();
    assert.equal((first.value as { event: { type: string } }).event.type, 'turn.started');
    const uuid = stdin.at(-1)!.uuid;
    return { uuid, drain: async () => {
      while (!(await reader.next()).done) { /* collect the terminal */ }
    } };
  };
  const session = createClaudeCodeSessionPorts({
    runtime, sessionId, binding: {} as never, selections: {}, models: () => [model], permissionModes: ['default'],
    root: true, onModels() {}, contextUsage: { unanswered() {} },
  });
  return { feed, runtime, session, diagnostics, observeReceipt, readReceipt, start, stdin, end };
}

test('a later same-value model retry cannot settle the first transport-reset write', async (t) => {
  const writes: string[] = [];
  const harness = fixture(t, {
    setModel: async (value: string) => {
      writes.push(value);
      if (writes.length === 1) throw Object.assign(new Error('scripted transport reset'), { code: 'ECONNRESET' });
    },
  });
  assert.equal((await selectModel(harness.session)).status, 'accepted');
  assert.equal((await selectModel(harness.session)).status, 'completed');
  assert.deepEqual(writes, [init.model, init.model]);
  const first = harness.readReceipt('model');
  assert.equal(await harness.observeReceipt(first), 'still owed');
  assert.equal(await harness.observeReceipt(harness.readReceipt('model', 1)), 'answered');
  harness.feed(init);
  await flush();
  assert.equal(await harness.observeReceipt(first), 'still owed');
});

test('an init showing the already selected model cannot settle a same-value write after a transport reset', async (t) => {
  const writes: string[] = [];
  const harness = fixture(t, {
    setModel: async (value: string) => {
      writes.push(value);
      if (writes.length === 2) throw Object.assign(new Error('scripted transport reset'), { code: 'ECONNRESET' });
    },
  });
  assert.equal((await selectModel(harness.session)).status, 'completed');
  assert.equal((await selectModel(harness.session)).status, 'accepted');
  assert.deepEqual(writes, [init.model, init.model]);
  const receipt = harness.readReceipt('model', 1);
  harness.feed(init);
  assert.equal(await harness.observeReceipt(receipt), 'still owed');
  harness.end();
  assert.deepEqual(await receipt, { kind: 'unanswered' });
  await flush();
  assert.deepEqual(harness.diagnostics.filter((entry) => entry.operation === 'model').map((entry) => entry.outcome), []);
});

test('ordinary turn end without the steering UUID keeps that write owed until exit', async (t) => {
  const harness = fixture(t);
  const turn = await harness.start('with-lost-steer');
  const steering = harness.runtime.steer(parseAgentTurnId('with-lost-steer'), parts);
  await flush();
  assert.equal(harness.stdin.length, 2);
  assert.notEqual(harness.stdin[1]!.uuid, turn.uuid);
  const receipt = harness.readReceipt('steer');
  harness.feed({ ...result, user_message_uuids: [turn.uuid] });
  await turn.drain();
  assert.equal((await steering).status, 'delivery_uncertain');
  assert.equal(await harness.observeReceipt(receipt), 'still owed');
  harness.end();
  assert.equal((await receipt).kind, 'unanswered');
  await flush();
  assert.deepEqual(harness.diagnostics.filter((entry) => entry.operation === 'steer').map((entry) => entry.outcome), []);
});

test('the first turn’s recorded init replay cannot settle the second prompt', async (t) => {
  const harness = fixture(t);
  const first = await harness.start('first-turn');
  const firstInit = { ...init, user_message_uuids: [first.uuid] };
  harness.feed(firstInit);
  await flush();
  assert.equal(await harness.observeReceipt(harness.readReceipt('prompt')), 'answered');
  harness.feed({ ...result, user_message_uuids: [first.uuid] });
  await first.drain();
  const second = await harness.start('next-turn');
  const receipt = harness.readReceipt('prompt', 1);
  assert.notEqual(second.uuid, first.uuid);
  assert.equal(await harness.observeReceipt(receipt), 'still owed');
  harness.feed(firstInit);
  await flush();
  assert.equal(await harness.observeReceipt(receipt), 'still owed');
  harness.feed({ ...result, user_message_uuids: [second.uuid] });
  await second.drain();
  assert.equal((await receipt).kind, 'answered');
});

test('a recorded background task turn leaves the next prompt owed until the process exits', async (t) => {
  const { events } = JSON.parse(readFileSync('fixtures/claude-code-2.1.328/sdk/subagents.json', 'utf8')) as { events: { message: Frame }[] };
  const firstInit = events[7]!.message;
  const backgroundInit = events[157]!.message;
  const backgroundResult = events[186]!.message;
  assert.equal(backgroundInit.subtype, 'init');
  assert.notEqual(backgroundInit.uuid, firstInit.uuid);
  assert.equal(backgroundInit.user_message_uuids, undefined);
  assert.equal(backgroundResult.origin.kind, 'task-notification');
  const harness = fixture(t);
  const first = await harness.start('starts-background-task');
  harness.feed({ ...firstInit, user_message_uuids: [first.uuid] });
  harness.feed(events[54]!.message);
  harness.feed({ ...events[129]!.message, user_message_uuids: [first.uuid] });
  await first.drain();
  assert.deepEqual(await harness.readReceipt('prompt'), { kind: 'answered', value: undefined });

  const second = await harness.start('next-application-turn');
  const receipt = harness.readReceipt('prompt', 1);
  for (const frame of [events[155]!.message, backgroundInit, backgroundResult]) harness.feed(frame);
  assert.equal(await harness.observeReceipt(receipt), 'still owed');
  harness.end();
  await second.drain();
  assert.deepEqual(await receipt, { kind: 'unanswered' });
});
