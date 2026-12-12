// ------------------------------------------------------------------------------------------------
//                turnImageClassification.test.ts - A generated image completed under a type the provider does not know - Dependencies: codexHarness, protocolSession
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';

import { codexSessionInput, createCodexTestInstance } from './support/codexHarness.js';
import { readProviderOutputs, settleWithin } from './support/providerExecutionReader.js';
import { canonicalEvents, completeNativeTurn, createProtocolSessionProcess, protocolTurn, startNativeTurn } from './support/protocolSession.js';

const THREAD = 'thread-image-classification';
const ONE_PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

test('an image Codex started as an image generation and completes under a type the provider does not know still publishes the image Codex saved', async (t) => {
  let savedPath = '';
  const codex = createProtocolSessionProcess({
    threadId: THREAD,
    onTurnStart(process, id) {
      startNativeTurn(process, id, THREAD, 'turn-image');
      const item = { id: 'image-1', revisedPrompt: 'A parser diagram' };
      process.push({ method: 'item/started', params: {
        threadId: THREAD, turnId: 'turn-image', item: { ...item, type: 'imageGeneration', status: 'inProgress' } } });
      process.push({ method: 'item/completed', params: {
        threadId: THREAD, turnId: 'turn-image', item: { ...item, type: 'imageGenerationV2', status: 'completed', savedPath } } });
      completeNativeTurn(process, THREAD, 'turn-image');
    },
  });
  const harness = await createCodexTestInstance({ processes: [codex] });
  t.after(() => harness.dispose());
  savedPath = join(harness.workingDirectory, 'generated.png');
  await writeFile(savedPath, ONE_PIXEL_PNG);
  const session = await harness.adapter.createSession(codexSessionInput(harness));
  const events = canonicalEvents(await settleWithin(
    Array.fromAsync(readProviderOutputs(session.startTurn(protocolTurn('codex-image-classification-turn')).outputs)), 'the turn to end'));

  assert.deepEqual(events.flatMap((event) => event.type === 'resource.updated'
    ? [[event.payload.resource.status, event.payload.resource.mediaType, event.payload.resource.byteSize, event.payload.resource.sha256]]
    : []), [
    ['pending', undefined, undefined, undefined],
    ['available', 'image/png', ONE_PIXEL_PNG.byteLength, createHash('sha256').update(ONE_PIXEL_PNG).digest('hex')],
  ]);
  assert.deepEqual(events.flatMap((event) => event.type === 'item.started' || event.type === 'item.completed'
    ? [[event.type, event.payload.itemKind, event.payload.status]]
    : []), [['item.started', 'dynamic_tool_call', 'in_progress'], ['item.completed', 'dynamic_tool_call', 'completed']]);
  assert.equal(events.at(-1)?.type, 'turn.completed');
  await session.close({ reason: 'other' });
});
