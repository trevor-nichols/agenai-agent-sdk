// ------------------------------------------------------------------------------------------------
//                seventhWireReview.test.ts - ACP write admission and ordered Grok state
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { Transform, Writable } from 'node:stream';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { grokBuildConfigOption, type GrokBuildJson } from '@agen-ai/provider-grok-build/testing';
import type { GrokBuildProcess, GrokBuildProcessFactory } from '@agen-ai/provider-grok-build/node';
import { createGrokBuildAdapterHarness, GROK_BUILD_TEST_THREAD_ID as sessionId, grokBuildTurnCommand } from './support/grokBuildAdapterTestHarness.js';
import { done } from './support/grokBuildRequestTestSupport.js';

const modeFrame = (mode: string) => ({ sessionId, update: { sessionUpdate: 'current_mode_update', currentModeId: mode } });

function appendAfterReply(child: GrokBuildProcess, next: (id: string | number) => Readonly<Record<string, unknown>> | undefined): GrokBuildProcess {
  const stdout = child.stdout.pipe(new Transform({ transform(chunk, _encoding, callback) {
    const { id } = JSON.parse(String(chunk));
    const frame = id === undefined ? undefined : next(id);
    callback(null, frame === undefined ? chunk : `${String(chunk)}${JSON.stringify({ jsonrpc: '2.0', ...frame })}\n`);
  } }));
  return { ...child, stdout };
}

test('a queued Grok plan prompt rechecks the mode at stdin before writing', async (t) => {
  let mode = 'auto';
  let notifyMode: ((method: string, params: GrokBuildJson) => void) | undefined;
  const nativeSetter = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const prompts: string[] = [];
  const setters: string[] = [];
  const processFactory: GrokBuildProcessFactory = (launch) => {
    const child = harness.peer.processFactory(launch);
    const stdin = new Writable({ write(chunk, _encoding, callback) {
      const frame = JSON.parse(String(chunk));
      child.stdin.write(chunk, (error) => {
        if (frame.method === 'session/set_mode' && frame.params.modeId === 'plan' && !error) {
          void release.promise.then(() => callback());
        } else callback(error);
      });
    } });
    return { ...child, stdin };
  };
  const harness = createGrokBuildAdapterHarness('scripted', [], [], { provider: { processFactory }, script: {
    onRequest(message, notify) {
      if (message.method === 'session/new') notify('session/update', modeFrame(mode));
      if (message.method === 'session/set_mode') {
        mode = (message.params as { modeId: string }).modeId;
        setters.push(mode);
        if (mode === 'plan') { notifyMode = notify; nativeSetter.resolve(); }
      }
      return undefined;
    },
    async onPrompt(turn) { prompts.push(mode); return done(turn); },
  } });
  t.after(async () => { release.resolve(); await harness.cleanup(); });
  const session = await harness.createSession();
  const running = Array.fromAsync(session.startTurn({ ...grokBuildTurnCommand(), interactionMode: 'plan' }).outputs);
  await nativeSetter.promise;
  // The peer has acknowledged the setter. Keep its write callback held so the prompt queues behind it.
  await setTimeout(40);
  assert.deepEqual(prompts, []);
  notifyMode!('session/update', modeFrame(mode = 'default'));
  await setTimeout(25);
  release.resolve();
  const last = (await running).at(-1);
  assert.equal(last?.kind === 'event' && last.event.type === 'turn.completed' && last.event.payload.outcome, 'failed');
  assert.deepEqual(prompts, []);
  assert.deepEqual(setters, ['plan']);
});

test('Grok publishes the confirmed turn and warns when the separate mode restore is rejected', async (t) => {
  let restoreId: string | number | undefined;
  const processFactory: GrokBuildProcessFactory = (launch) => {
    const child = harness.peer.processFactory(launch);
    const stdout = child.stdout.pipe(new Transform({ transform(chunk, _encoding, callback) {
      const { id } = JSON.parse(String(chunk));
      if (id === undefined || id !== restoreId) return callback(null, chunk);
      callback(null, `${JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32602, message: 'Fixture rejected restore' } })}\n`);
    } }));
    return { ...child, stdout };
  };
  const harness = createGrokBuildAdapterHarness('scripted', [], [], { provider: { processFactory }, script: {
    onRequest(message, notify) {
      if (message.method === 'session/new') notify('session/update', modeFrame('auto'));
      if (message.method === 'session/set_mode' && (message.params as { modeId: string }).modeId === 'auto') {
        restoreId = message.id;
        return {};
      }
      return undefined;
    },
  } });
  t.after(harness.cleanup);
  const session = await harness.createSession();
  const outputs = await Array.fromAsync(session.startTurn({ ...grokBuildTurnCommand(), interactionMode: 'plan' }).outputs);
  const events = outputs.flatMap((output) => output.kind === 'event' ? [output.event] : []);
  assert.deepEqual(events.flatMap((event) => event.type === 'runtime.warning' ? [event.payload.code] : []),
    ['grok_build_turn_mode_restore_failed']);
  const final = events.at(-1);
  assert.equal(final?.type === 'turn.completed' && final.payload.outcome, 'completed');
  assert.deepEqual(harness.peer.terminations, [1]);
});

test('Grok merges null and omitted message ids into the same assistant and reasoning items', async (t) => {
  const harness = createGrokBuildAdapterHarness('scripted', [], [], { script: {
    async onPrompt(turn) {
      for (const sessionUpdate of ['agent_message_chunk', 'agent_thought_chunk']) {
        turn.notify('session/update', { sessionId, update: { sessionUpdate, messageId: null, _meta: null,
          content: { type: 'text', text: 'first\n', annotations: null, _meta: null } } });
        turn.notify('session/update', { sessionId, update: { sessionUpdate,
          content: { type: 'text', text: 'second' } } });
      }
      return { stopReason: 'end_turn', _meta: null, userMessageId: null, usage: null };
    },
  } });
  t.after(harness.cleanup);
  const execution = await harness.startTurn(grokBuildTurnCommand());
  const events = (await Array.fromAsync(execution.outputs)).flatMap((output) => output.kind === 'event' ? [output.event] : []);
  for (const kind of ['assistant_text', 'reasoning_summary']) {
    const deltas = events.flatMap((event) => event.type === 'content.delta' && event.payload.streamKind === kind ? [event.payload] : []);
    assert.deepEqual(deltas.map(({ delta }) => delta), ['first\n', 'second']);
    assert.equal(new Set(deltas.map(({ itemId }) => itemId)).size, 1);
  }
  assert.equal(events.at(-1)?.type, 'turn.completed');
});

test('a standard Grok configuration update supersedes the setter reply and rolls back the native model', async (t) => {
  let model = 'grok-4.7';
  let setterId: string | number | undefined;
  const setters: string[] = [];
  const prompts: string[] = [];
  const processFactory: GrokBuildProcessFactory = (launch) => appendAfterReply(harness.peer.processFactory(launch), (id) => {
    if (id !== setterId) return undefined;
    model = 'grok-4.6';
    return { method: 'session/update', params: { sessionId,
      update: { sessionUpdate: 'config_option_update', configOptions: [grokBuildConfigOption('model', model)] } } };
  });
  const harness = createGrokBuildAdapterHarness('scripted', [], [], { provider: { processFactory }, script: {
    sessionNew: { sessionId, configOptions: [grokBuildConfigOption('model', model)] },
    onRequest(message) {
      if (message.method !== 'session/set_config_option') return undefined;
      model = (message.params as { value: string }).value;
      setters.push(model);
      if (model === 'grok-4.5') setterId = message.id;
      return { configOptions: [grokBuildConfigOption('model', model)] };
    },
    async onPrompt(turn) { prompts.push(model); return done(turn); },
  } });
  t.after(harness.cleanup);
  const session = await harness.createSession();
  assert.equal(session.configuration.kind, 'selectable');
  const result = await session.configuration.applyConfigurationSelection({ selection: { key: 'model', expectedCatalogRevision: 1,
    expectedFieldRevision: 1, value: { fieldKind: 'single_select', optionId: 'grok-4.5' } } });
  assert.equal(result.status, 'failed');
  await Array.fromAsync(session.startTurn(grokBuildTurnCommand()).outputs);
  assert.deepEqual(setters, ['grok-4.5', 'grok-4.7']);
  assert.deepEqual(prompts, ['grok-4.7']);
});
