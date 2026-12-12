import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';

import type { ScriptedCodexProcess } from '../src/testing/index.js';
import { withPlantingInstance, withRawPlantingInstance } from './support/displayPlanting.js';
import { turnStarted } from './support/subagentTurn.js';
import { receipt } from './support/turnStartScript.js';
import { codexSessionInput, createCodexTestInstance } from './support/codexHarness.js';
import { providerOutputIterator, settleWithin } from './support/providerExecutionReader.js';
import { canonicalEvents, completeNativeTurn, createProtocolSessionProcess, protocolTurn, startNativeTurn } from './support/protocolSession.js';

test('a paused registry reader backpressures stdout and resumes with every native frame and the terminal', async (t) => {
  const threadId = 'thread-backpressure';
  const turnId = 'turn-backpressure';
  const itemId = 'command-backpressure';
  const codex = createProtocolSessionProcess({
    threadId,
    onTurnStart(process, id) { startNativeTurn(process, id, threadId, turnId); },
  });
  const harness = await createCodexTestInstance({ processes: [codex] });
  t.after(harness.dispose);
  const session = await harness.adapter.createSession(codexSessionInput(harness));
  const reader = providerOutputIterator(session.startTurn(protocolTurn('backpressured-reader')).outputs);
  const started = await settleWithin(reader.next(), 'turn start');
  assert.ok(!started.done && started.value.kind === 'event' && started.value.event.type === 'turn.started');

  const item = { id: itemId, type: 'commandExecution', command: 'printf line' };
  codex.push({ method: 'item/started', params: { threadId, turnId, item: { ...item, status: 'inProgress' } } });
  const expected = Array.from({ length: 33_100 }, (_, index) => `${index}\n`);
  for (const delta of expected) codex.push({ method: 'item/commandExecution/outputDelta', params: { threadId, turnId, itemId, delta } });
  codex.push({ method: 'item/completed', params: { threadId, turnId, item: { ...item, status: 'completed', exitCode: 0, durationMs: 17 } } });
  completeNativeTurn(codex, threadId, turnId);
  assert.equal(codex.killed(), false);
  assert.equal(codex.process.stdout.isPaused(), true);
  assert.ok(codex.process.stdout.readableLength > 0);
  codex.exit(0);
  // A process exit must not start the drain deadline while stdout is backpressured.
  await setTimeout(300);
  const events = canonicalEvents(await Array.fromAsync({ [Symbol.asyncIterator]: () => reader }));
  assert.deepEqual(events.flatMap((event) => event.type === 'content.delta' ? [event.payload.delta] : []), expected);
  const completed = events.find((event) => event.type === 'item.completed' && event.payload.itemKind === 'command_execution');
  assert.ok(completed?.type === 'item.completed' && completed.payload.itemKind === 'command_execution');
  assert.deepEqual(completed.payload.details, { commandSummary: 'printf line', exitCode: 0, durationMs: 17 });
  const terminal = events.at(-1);
  assert.ok(terminal?.type === 'turn.completed' && terminal.payload.outcome === 'completed');
});

for (const timing of ['before the interrupt write', 'after the interrupt write'] as const) {
  test(`interrupt accepts with output paused when the backlog fills ${timing}`, async (t) => {
    const threadId = 'thread-paused-interrupt';
    const turnId = 'turn-paused-interrupt';
    const item = { id: 'command-interrupt', type: 'commandExecution', command: 'printf line' };
    const interruptReceipt = Promise.withResolvers<string | number>();
    const diagnostics: string[] = [];
    const codex = createProtocolSessionProcess({
      threadId,
      onTurnStart(process, id) { startNativeTurn(process, id, threadId, turnId); },
      onMessage(_process, request) {
        if ('method' in request && 'id' in request && request.method === 'turn/interrupt') interruptReceipt.resolve(request.id);
      },
    });
    const harness = await createCodexTestInstance({ processes: [codex], options: {
      onDiagnostic(diagnostic) { diagnostics.push(diagnostic.reasonCode); },
    } });
    t.after(harness.dispose);
    const session = await harness.adapter.createSession(codexSessionInput(harness));
    const execution = session.startTurn(protocolTurn('interrupt-paused-reader'));
    const reader = providerOutputIterator(execution.outputs);
    const started = await settleWithin(reader.next(), 'turn start');
    assert.ok(!started.done && started.value.kind === 'event' && started.value.event.type === 'turn.started');
    const expected = Array.from({ length: 66_000 }, (_, index) => `${index}\n`);
    const publish = () => {
      codex.push({ method: 'item/started', params: { threadId, turnId, item: { ...item, status: 'inProgress' } } });
      for (const delta of expected) codex.push({ method: 'item/commandExecution/outputDelta', params: { threadId, turnId, itemId: item.id, delta } });
      assert.equal(codex.process.stdout.isPaused(), true);
    };

    assert.ok(session.interruption.kind === 'supported');
    if (timing === 'before the interrupt write') publish();
    const controller = new AbortController();
    const interrupted = session.interruption.interruptTurn({
      turnId: execution.turnId, reason: 'user_requested', signal: controller.signal,
    });
    const id = await settleWithin(interruptReceipt.promise, 'Codex to receive the interrupt while the reader is paused');
    // Let the write settle before filling the queue in this variant.
    await new Promise<void>(setImmediate);
    if (timing === 'after the interrupt write') publish();
    const refused = timing === 'after the interrupt write';
    codex.push(refused ? { id, error: { code: -32600, message: 'Interrupt lost a native race.' } } : { id, result: {} });
    codex.push({ method: 'item/completed', params: { threadId, turnId, item: { ...item, status: 'declined', exitCode: 130, durationMs: 17 } } });
    codex.push({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'interrupted', items: [] } } });

    assert.deepEqual(await settleWithin(interrupted, 'interrupt acceptance with the reader still paused'), { status: 'accepted' });
    controller.abort();
    assert.deepEqual(diagnostics, []);
    const outputs = await Array.fromAsync({ [Symbol.asyncIterator]: () => reader });
    const events = canonicalEvents(outputs);
    assert.deepEqual(events.flatMap((event) => event.type === 'content.delta' ? [event.payload.delta] : []), expected);
    const completed = events.find((event) => event.type === 'item.completed');
    assert.ok(completed?.type === 'item.completed');
    assert.equal(completed.payload.status, 'canceled');
    const terminal = events.at(-1);
    assert.ok(terminal?.type === 'turn.completed' && terminal.payload.outcome === 'canceled');
    assert.deepEqual(diagnostics.filter((code) => code === 'codex_turn_interrupt_rejected'), refused ? ['codex_turn_interrupt_rejected'] : []);
    assert.equal(outputs.length, events.length, 'the late receipt belongs to the interrupt, not the execution output');
  });
}

for (const [readerKind, withInstance] of [['provider', withRawPlantingInstance], ['registry', withPlantingInstance]] as const) {
  test(`close drains every complete frame from a paused stdout chunk with a ${readerKind} reader`, async () => {
    const turnId = 'turn-close-chunk';
    const item = { id: 'command-close-chunk', type: 'commandExecution', command: 'printf line' };
    const secret = 'test-value-close-chunk-0123456789abcdef';
    let process: ScriptedCodexProcess | undefined;
    let guardedWhileRunning = false;
    const guarded: string[] = [];
    await withInstance({
      env: { CODEX_ACCESS_TOKEN: secret },
      policy(value, context) {
        if (context.field === 'command_output') {
          guarded.push(value);
          if (value === '[REDACTED]\n') guardedWhileRunning = process?.killed() === false;
        }
        return value;
      },
      react(message, codex) {
        if (!('method' in message && 'id' in message)) return undefined;
        if (message.method === 'turn/interrupt') return [];
        if (message.method !== 'turn/start') return undefined;
        process = codex;
        return [receipt(message.id, turnId), turnStarted(String(message.params?.threadId), turnId)];
      },
    }, async (harness) => {
      const { sessionId, configuration, workingDirectory, onBindingCreated } = codexSessionInput(harness);
      const session = await harness.instance.adapter.createSession({ sessionId, configuration, workingDirectory, onBindingCreated });
      try {
        const threadId = session.binding.conversationId;
        const reader = providerOutputIterator(session.startTurn(protocolTurn('close-paused-chunk')).outputs);
        const started = await settleWithin(reader.next(), 'turn start');
        assert.ok(!started.done && started.value.kind === 'event' && started.value.event.type === 'turn.started');
        assert.ok(process);

        const expected = Array.from({ length: 33_101 }, (_, index) => `${index}\n`);
        const frame = (delta: string) => ({ method: 'item/commandExecution/outputDelta', params: { threadId, turnId, itemId: item.id, delta } });
        const frames = [
          { method: 'item/started', params: { threadId, turnId, item: { ...item, status: 'inProgress' } } },
          ...expected.map(frame),
          frame(secret.slice(0, 17)), frame(`${secret.slice(17)}\n`),
        ];
        process.writeStdout(frames.map((entry) => `${JSON.stringify(entry)}\n`).join('') + '{"method":"unfinished');
        assert.equal(process.process.stdout.isPaused(), true);
        await settleWithin(session.close({ reason: 'other' }), 'close with the reader still paused');
        assert.equal(process.killed(), true);

        const events: ReturnType<typeof canonicalEvents> = [];
        await assert.rejects(async () => {
          for await (const output of { [Symbol.asyncIterator]: () => reader }) {
            if (output.kind === 'event') events.push(output.event);
          }
        }, readerKind === 'provider' ? /Codex app-server .*closed/u : /provider session was closed/u);
        const deltas = events.flatMap((event) => event.type === 'content.delta' ? [event.payload.delta] : []);
        if (readerKind === 'provider') {
          assert.equal(deltas.length, expected.length + 1);
          assert.deepEqual(deltas, [...expected, '[REDACTED]\n']);
          const settlements = events.filter((event) => event.type === 'item.completed');
          assert.equal(settlements.length, 1);
          assert.ok(settlements[0]?.type === 'item.completed' && settlements[0].payload.itemKind === 'command_execution');
          assert.equal(settlements[0].payload.status, 'failed');
          assert.equal(settlements[0].payload.details?.commandSummary, item.command);
        }
        assert.equal(guarded.length, expected.length + 1);
        assert.deepEqual(guarded, [...expected, '[REDACTED]\n']);
        assert.equal(guardedWhileRunning, true, 'close ran the guarded output before stopping Codex');
        const discarded = harness.callbacks.filter((entry) => typeof entry === 'object' && entry !== null
          && 'reasonCode' in entry && entry.reasonCode === 'codex_app_server_stdout_fragment_discarded');
        assert.equal(discarded.length, 1, JSON.stringify(harness.callbacks));
      } finally {
        await session.close({ reason: 'other' });
      }
    });
  });
}
