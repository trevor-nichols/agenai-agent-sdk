// ------------------------------------------------------------------------------------------------
//                sixthModeReview.test.ts - Wire-ordered native mode ownership and timeout reporting
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { Transform } from 'node:stream';
import test from 'node:test';
import { parseAgentTurnId } from '@agen-ai/agent-protocol';
import type { AgentProviderSession } from '@agen-ai/agent-runtime';
import type { ProviderDiagnostic } from '@agen-ai/provider-kit';
import { createGrokBuildAdapterHarness, GROK_BUILD_TEST_THREAD_ID, grokBuildTurnCommand } from './support/grokBuildAdapterTestHarness.js';
import { done } from './support/grokBuildRequestTestSupport.js';

const sessionId = GROK_BUILD_TEST_THREAD_ID;
const modeUpdate = (mode: string) => ({ sessionId, update: { sessionUpdate: 'current_mode_update', currentModeId: mode } });

async function run(session: AgentProviderSession, interactionMode: 'plan' | 'default') {
  const outputs = await Array.fromAsync(session.startTurn({ ...grokBuildTurnCommand(), interactionMode,
    turnId: parseAgentTurnId(`mode-${interactionMode}`),
  }).outputs);
  return outputs.flatMap((output) => output.kind === 'event' && output.event.type === 'turn.completed' ? [output.event.payload] : []).at(-1);
}

test('Grok mode update after the setter acknowledgement prevents dispatch in the wrong mode', async (t) => {
  let mode = 'auto';
  let setterId: string | number | undefined;
  const promptModes: string[] = [];
  const setters: string[] = [];
  const harness = createGrokBuildAdapterHarness('scripted', [], [], { provider: {
    processFactory(launch) {
      const child = harness.peer.processFactory(launch);
      const stdout = child.stdout.pipe(new Transform({ transform(chunk, _encoding, callback) {
        const { id } = JSON.parse(String(chunk));
        if (id === undefined || id !== setterId) return callback(null, chunk);
        mode = 'default';
        const update = { jsonrpc: '2.0', method: 'session/update', params: modeUpdate(mode) };
        callback(null, `${String(chunk)}${JSON.stringify(update)}\n`);
      } }));
      return { ...child, stdout };
    },
  }, script: {
    onRequest(message, notify) {
      if (message.method === 'session/new' || message.method === 'session/load') notify('session/update', modeUpdate(mode));
      if (message.method === 'session/set_mode') {
        mode = (message.params as { modeId: string }).modeId;
        setters.push(mode);
        if (mode === 'plan') setterId = message.id;
      }
      return undefined;
    },
    async onPrompt(turn) { promptModes.push(mode); return done(turn); },
  } });
  t.after(harness.cleanup);
  const session = await harness.createSession();
  assert.equal((await run(session, 'plan'))?.outcome, 'failed');
  assert.deepEqual(promptModes, []);
  assert.equal((await run(session, 'default'))?.outcome, 'completed');
  assert.deepEqual(promptModes, ['default']);
  assert.deepEqual(setters, ['plan']);
});

test('Grok keeps a plan mode it left and re-entered during the prompt', async (t) => {
  let mode = 'auto';
  const promptModes: string[] = [];
  const setters: string[] = [];
  const harness = createGrokBuildAdapterHarness('scripted', [], [], { script: {
    onRequest(message, notify) {
      if (message.method === 'session/new') notify('session/update', modeUpdate(mode));
      if (message.method === 'session/set_mode') {
        mode = (message.params as { modeId: string }).modeId;
        setters.push(mode);
      }
      return undefined;
    },
    async onPrompt(turn) {
      promptModes.push(mode);
      if (promptModes.length === 1) {
        turn.notify('session/update', modeUpdate('default'));
        turn.notify('session/update', modeUpdate(mode = 'plan'));
      }
      return done(turn);
    },
  } });
  t.after(harness.cleanup);
  const session = await harness.createSession();
  assert.equal((await run(session, 'plan'))?.outcome, 'completed');
  assert.equal((await run(session, 'default'))?.outcome, 'completed');
  assert.deepEqual(promptModes, ['plan', 'plan']);
  assert.deepEqual(setters, ['plan']);
});

for (const method of ['session/new', 'session/load'] as const) {
  test(`Grok ${method} keeps the mode reported after its response`, async (t) => {
    let openingId: string | number | undefined;
    const harness = createGrokBuildAdapterHarness('scripted', [], [], { provider: {
      processFactory(launch) {
        const child = harness.peer.processFactory(launch);
        const stdout = child.stdout.pipe(new Transform({ transform(chunk, _encoding, callback) {
          const { id } = JSON.parse(String(chunk));
          if (id === undefined || id !== openingId) return callback(null, chunk);
          const update = { jsonrpc: '2.0', method: 'session/update', params: modeUpdate('plan') };
          callback(null, `${String(chunk)}${JSON.stringify(update)}\n`);
        } }));
        return { ...child, stdout };
      },
    }, script: {
      onRequest(message) {
        if (message.method !== method) return undefined;
        openingId = message.id;
        return {
          ...(method === 'session/new' ? { sessionId } : {}),
          modes: { currentModeId: 'auto', availableModes: [{ id: 'auto', name: 'Auto' }, { id: 'plan', name: 'Plan' }] },
        };
      },
    } });
    t.after(harness.cleanup);
    const session = await (method === 'session/new' ? harness.createSession() : harness.openSession());
    assert.equal((await run(session, 'plan'))?.outcome, 'completed');
    assert.equal(harness.peer.received.some(({ method }) => method === 'session/set_mode'), false);
  });
}

test('an entered Grok mode setter timeout reports one content-free diagnostic', async (t) => {
  const held = Promise.withResolvers<Record<string, never>>();
  const diagnostics: ProviderDiagnostic[] = [];
  const harness = createGrokBuildAdapterHarness('scripted', [], [], { provider: {
    limits: { requestTimeoutMs: 500 }, onDiagnostic: (value) => diagnostics.push(value),
  }, script: { onRequest(message) { return message.method === 'session/set_mode' ? held.promise : undefined; } } });
  t.after(async () => { held.resolve({}); await harness.cleanup(); });
  const session = await harness.createSession();
  assert.equal((await run(session, 'plan'))?.outcome, 'failed');
  assert.deepEqual(harness.peer.received.filter(({ method }) => method === 'session/set_mode').map(({ params }) => params), [{ sessionId, modeId: 'plan' }]);
  assert.equal(harness.peer.received.some(({ method }) => method === 'session/prompt'), false);
  assert.deepEqual(diagnostics.map(({ reasonCode }) => reasonCode), ['grok_build_mode_set_timeout']);
});
