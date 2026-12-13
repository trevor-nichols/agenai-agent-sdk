import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentTurnId } from '@agen-ai/agent-protocol';
import type { ProviderDisplayPolicy } from '@agen-ai/provider-kit';

import { codexSessionInput } from './support/codexHarness.js';
import { withPlantingInstance, withRawPlantingInstance } from './support/displayPlanting.js';
import { AT, messageTurn, piece, scriptedTurn } from './support/displayScriptedTurns.js';
import { playTurn } from './support/plantedTurns.js';
import { readProviderOutputs, settleWithin } from './support/providerExecutionReader.js';

const unavailable = () => new Error('application callback unavailable');

test('process diagnostics and stderr observers cannot fail or hold a turn', async (t) => {
  for (const mode of ['throw', 'reject', 'pending'] as const) await t.test(mode, async () => {
    let diagnostics = 0;
    let stderr = 0;
    const fail = () => {
      if (mode === 'throw') throw unavailable();
      if (mode === 'reject') return Promise.reject(unavailable());
      return new Promise<void>(() => {});
    };
    await withPlantingInstance({
      turnsByPrompt: { callbacks: scriptedTurn([{ method: 'warning', params: {
        threadId: AT.threadId, message: 'A native warning.', newField: true,
      } }]) },
      onDiagnostic(diagnostic) {
        if (diagnostic.reasonCode !== 'codex_app_server_field_ignored') return;
        diagnostics++;
        return fail();
      },
      onStderr() { stderr++; return fail(); },
      react(message, codex) {
        if ('method' in message && message.method === 'turn/start') codex.writeStderr('Native stderr.\n');
        return undefined;
      },
    }, async (codex) => {
      const run = await settleWithin(playTurn(codex, 'callbacks'), 'completion with unavailable observers');
      assert.equal(run.failure, undefined);
      assert.equal(run.events.at(-1)?.type, 'turn.completed');
      assert.equal(diagnostics, 1);
      assert.ok(stderr > 0);
      await new Promise<void>(setImmediate);
    });
  });
});

test('a failed or asynchronous display policy hides the affected text and lets the turn complete', async () => {
  for (const mode of ['throw', 'reject', 'pending'] as const) {
    let attempts = 0;
    const policy = ((value: string, context: Parameters<ProviderDisplayPolicy>[1]) => {
      if (context.field !== 'assistant_text') return value;
      attempts++;
      if (mode === 'throw') throw unavailable();
      if (mode === 'reject') return Promise.reject(unavailable());
      return new Promise<string>(() => {});
    }) as unknown as ProviderDisplayPolicy;
    await withPlantingInstance({ policy, turnsByPrompt: { callbacks: messageTurn(['Do not show this.']) } }, async (codex) => {
      const run = await settleWithin(playTurn(codex, 'callbacks'), 'completion without display policy text');
      assert.equal(run.failure, undefined);
      assert.equal(run.events.filter((event) => event.type === 'content.delta').map((event) => event.payload.delta).join(''), '[REDACTED]');
      assert.equal(run.events.at(-1)?.type, 'turn.completed');
      assert.ok(attempts > 0);
      await new Promise<void>(setImmediate);
    });
  }
});

test('raw provider binding and dispatch observers contain rejected returns', async () => {
  const childId = 'callback-child';
  await withRawPlantingInstance({ turnsByPrompt: { callbacks: scriptedTurn([piece('item/completed', { item: {
    type: 'collabAgentToolCall', id: 'callback-spawn', tool: 'spawnAgent', status: 'completed',
    receiverThreadIds: [childId], agentsStates: { [childId]: { status: 'running' } },
  } })]) } }, async (codex) => {
    const callbacks: string[] = [];
    const { sessionId, configuration, workingDirectory } = codexSessionInput(codex);
    const session = await codex.instance.adapter.createSession({ sessionId, configuration, workingDirectory,
      onBindingCreated: async () => { callbacks.push('binding'); throw unavailable(); },
    });
    try {
      const execution = session.startTurn({
        turnId: parseAgentTurnId('callback-turn'), interactionMode: 'default', parts: [{ type: 'text', text: 'callbacks' }],
      });
      const events = [];
      for await (const output of readProviderOutputs(execution.outputs)) if (output.kind === 'event') events.push(output.event);
      const node = events.find((event) => event.type === 'collaboration.updated')?.payload.node;
      assert.ok(node && session.collaboration.kind === 'supported');
      assert.ok(await session.collaboration.controlCollaboration({
        control: { action: 'inspect', collaborationId: node.collaborationId },
        onProviderExecutionStarted: async () => { callbacks.push('dispatch'); throw unavailable(); },
      }));
      assert.deepEqual(callbacks, ['binding', 'dispatch']);
      assert.equal(events.at(-1)?.type, 'turn.completed');
      await new Promise<void>(setImmediate);
    } finally {
      await session.close({ reason: 'other' });
    }
  });
});
