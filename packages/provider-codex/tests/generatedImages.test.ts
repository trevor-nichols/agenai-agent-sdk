// ------------------------------------------------------------------------------------------------
//                generatedImages.test.ts - Codex images degrade instead of failing the turn - Dependencies: codexHarness, generatedImages
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { parseAgentTurnId, type AgentEvent } from '@agen-ai/agent-protocol';

import { CODEX_GENERATED_IMAGE_MAX_RESOURCES_PER_TURN, createCodexGeneratedImages } from '../src/node/generatedImages.js';
import type { CodexAppServerInboundMessage } from '../src/node/protocol.js';
import { createScriptedCodexProcess } from '../src/testing/index.js';
import { codexSessionInput, createCodexTestInstance } from './support/codexHarness.js';
import { readProviderOutputs, settleWithin } from './support/providerExecutionReader.js';
import { withPlantingInstance } from './support/displayPlanting.js';
import { piece, scriptedTurn } from './support/displayScriptedTurns.js';
import { codexTestConfiguration } from './support/testConfiguration.js';

const ONE_PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);
const TURN_ID = parseAgentTurnId('codex-generated-images-turn');

async function imageRoot(t: import('node:test').TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'agenai-codex-images-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const image = join(root, 'generated.png');
  await writeFile(image, ONE_PIXEL_PNG);
  return { root, image };
}

const imageItem = (id: string, savedPath: string) =>
  ({ type: 'imageGeneration', id, status: 'completed', revisedPrompt: 'A parser diagram', savedPath });

test('a real image digest containing a declared credential remains valid through completion and inspection', async (t) => {
  const { image } = await imageRoot(t);
  const digest = createHash('sha256').update(ONE_PIXEL_PNG).digest('hex');
  const turn = scriptedTurn([piece('item/completed', { item: imageItem('image-digest', image) })]);
  await withPlantingInstance({ extraSecretValues: [digest.slice(19, 27)], turnsByPrompt: { image: turn } }, async (codex) => {
    const session = await codex.instance.adapter.createSession(codexSessionInput(codex));
    try {
      const events = (await settleWithin(Array.fromAsync(readProviderOutputs(session.startTurn({
        turnId: TURN_ID, interactionMode: 'default', parts: [{ type: 'text', text: 'image' }],
      }).outputs)), "the turn's terminal")).flatMap((output) => output.kind === 'event' ? [output.event] : []);
      const resource = events.find((event) => event.type === 'resource.updated')?.payload.resource;
      assert.equal(resource?.sha256, digest);
      const terminal = events.at(-1);
      assert.ok(terminal?.type === 'turn.completed' && terminal.payload.outcome === 'completed');
      assert.equal(session.generatedResources.kind, 'supported');
      const inspected = await session.generatedResources.getGeneratedResource({ resourceId: resource.resourceId });
      assert.equal(inspected.descriptor.sha256, digest);
      assert.equal(inspected.candidate?.descriptor.digest?.value, digest);
    } finally {
      await session.close({ reason: 'other' });
    }
  });
});

test('a turn that generates more images than it may publish reports the extra ones and completes', async (t) => {
  const { image } = await imageRoot(t);
  const count = CODEX_GENERATED_IMAGE_MAX_RESOURCES_PER_TURN + 1;
  const codex = createScriptedCodexProcess([
    { id: 'agenai-codex-1', result: { userAgent: 'codex_cli_rs/0.167.2' } },
    { id: 'agenai-codex-2', result: { config: {} } },
    { id: 'agenai-codex-3', result: { requirements: null } },
    { id: 'agenai-codex-4', result: { thread: { id: 'thread-images' } } },
    { id: 'agenai-codex-5', result: { turn: { id: 'turn-images' } } },
    { method: 'turn/started', params: { threadId: 'thread-images', turn: { id: 'turn-images', items: [], status: 'inProgress' } } },
    ...Array.from({ length: count }, (_, index): CodexAppServerInboundMessage => ({ method: 'item/completed', params: {
      threadId: 'thread-images', turnId: 'turn-images', item: imageItem(`image-${index}`, image) } })),
    { method: 'turn/completed', params: { threadId: 'thread-images', turn: { id: 'turn-images', items: [], status: 'completed' } } },
  ]);
  const harness = await createCodexTestInstance({ processes: [codex] });
  t.after(() => harness.dispose());
  const session = await harness.adapter.createSession(codexSessionInput(harness, {
    sessionId: 'codex-generated-images-session',
    configuration: codexTestConfiguration('codex-generated-images-configuration'),
  }));
  const events: AgentEvent[] = (await Array.fromAsync(readProviderOutputs(session.startTurn({
    turnId: TURN_ID, interactionMode: 'default', parts: [{ type: 'text', text: 'Draw it many times.' }],
  }).outputs))).flatMap((output) => output.kind === 'event' ? [output.event] : []);
  const resources = events.flatMap((event) => event.type === 'resource.updated' ? [event.payload.resource] : []);
  assert.equal(resources.length, CODEX_GENERATED_IMAGE_MAX_RESOURCES_PER_TURN);
  assert.ok(resources.every((resource) => resource.status === 'available'));
  assert.deepEqual(events.flatMap((event) => event.type === 'runtime.warning' ? [event.payload.code] : []),
    ['codex_generated_image_not_published']);
  const terminal = events.at(-1);
  assert.ok(terminal?.type === 'turn.completed' && terminal.payload.outcome === 'completed');
  await session.close({ reason: 'other' });
});

test('an image Codex completes with a status it does not send stays open and pending, whatever Codex saved; only its own failure is unavailable', async (t) => {
  const { image } = await imageRoot(t);
  const completedImage = (id: string, status: string, savedPath: string | null = image, fields = {}): CodexAppServerInboundMessage => ({
    method: 'item/completed', params: { threadId: 'thread-images', turnId: 'turn-images', item: { ...imageItem(id, image), status, savedPath, ...fields } } });
  const usageLimit = { failure: { type: 'usageLimitExceeded', limitId: 'images', resetsAt: null } };
  const codex = createScriptedCodexProcess([
    { id: 'agenai-codex-1', result: { userAgent: 'codex_cli_rs/0.167.2' } },
    { id: 'agenai-codex-2', result: { config: {} } },
    { id: 'agenai-codex-3', result: { requirements: null } },
    { id: 'agenai-codex-4', result: { thread: { id: 'thread-images' } } },
    { id: 'agenai-codex-5', result: { turn: { id: 'turn-images' } } },
    { method: 'turn/started', params: { threadId: 'thread-images', turn: { id: 'turn-images', items: [], status: 'inProgress' } } },
    completedImage('image-unknown', 'partiallyDelivered'),
    completedImage('image-unknown-unsaved', 'partiallyDelivered', null),
    completedImage('image-other-spelling', 'COMPLETED'),
    completedImage('image-failed', 'failed', null),
    completedImage('image-limited', 'failed', null, usageLimit),
    // A completed status beside Codex's failure is still a failure.
    completedImage('image-contradicted', 'completed', image, usageLimit),
    // The undeclared result field cannot stand in for a saved image.
    completedImage('image-unsaved', 'completed', null, { result: 'aW1hZ2U=' }),
    completedImage('image-relative-path', 'completed', 'relative.png'),
    { method: 'turn/completed', params: { threadId: 'thread-images', turn: { id: 'turn-images', items: [], status: 'completed' } } },
  ]);
  const harness = await createCodexTestInstance({ processes: [codex] });
  t.after(() => harness.dispose());
  const session = await harness.adapter.createSession(codexSessionInput(harness, {
    sessionId: 'codex-generated-images-status-session',
    configuration: codexTestConfiguration('codex-generated-images-status-configuration'),
  }));
  const events: AgentEvent[] = (await settleWithin(Array.fromAsync(readProviderOutputs(session.startTurn({
    turnId: TURN_ID, interactionMode: 'default', parts: [{ type: 'text', text: 'Draw it.' }],
  }).outputs)), "the turn's outputs")).flatMap((output) => output.kind === 'event' ? [output.event] : []);
  assert.deepEqual(events.flatMap((event) => event.type === 'resource.updated'
    ? [{ status: event.payload.resource.status, code: event.payload.resource.error?.code }] : []), [
    { status: 'pending', code: undefined },
    { status: 'pending', code: undefined },
    { status: 'pending', code: undefined },
    { status: 'unavailable', code: 'codex_image_generation_failed' },
    { status: 'unavailable', code: 'codex_image_generation_usage_limit' },
    { status: 'unavailable', code: 'codex_image_generation_usage_limit' },
    { status: 'pending', code: undefined },
    { status: 'unavailable', code: 'codex_image_generation_failed' },
  ]);
  assert.deepEqual(events.flatMap((event) => event.type === 'item.updated' || event.type === 'item.completed'
    ? [[event.type, event.providerRefs?.itemId, event.payload.status]] : []), [
    ['item.updated', 'image-unknown', 'unknown'],
    ['item.updated', 'image-unknown-unsaved', 'unknown'],
    ['item.updated', 'image-other-spelling', 'unknown'],
    ['item.completed', 'image-failed', 'failed'],
    ['item.completed', 'image-limited', 'failed'],
    ['item.completed', 'image-contradicted', 'failed'],
    ['item.updated', 'image-unsaved', 'unknown'],
    ['item.completed', 'image-relative-path', 'completed'],
    // Only the turn's end settles an item whose completion status Codex has not defined, and never as a success.
    ['item.completed', 'image-unknown', 'failed'],
    ['item.completed', 'image-unknown-unsaved', 'failed'],
    ['item.completed', 'image-other-spelling', 'failed'],
    ['item.completed', 'image-unsaved', 'failed'],
  ]);
  await session.close({ reason: 'other' });
});

test('a saved image is read only as the regular file Codex wrote, never through a link', async (t) => {
  const { root, image } = await imageRoot(t);
  const linked = join(root, 'linked.png');
  await symlink(image, linked);
  const directory = join(root, 'directory.png');
  await mkdir(directory);
  const images = createCodexGeneratedImages();
  const observe = async (id: string, savedPath: string) => {
    const item = imageItem(id, savedPath);
    await images.load(item, TURN_ID);
    const observed = images.observe({ item, completed: true, turnId: TURN_ID, occurredAt: '2026-11-17T12:00:00.000Z' });
    assert.ok(observed?.kind === 'published');
    return observed.descriptor;
  };
  for (const [id, path] of [['linked', linked], ['directory', directory]] as const) {
    const descriptor = await observe(id, path);
    assert.equal(descriptor.status, 'unavailable');
    assert.equal(descriptor.error?.code, 'codex_generated_image_unreadable');
  }
  const available = await observe('regular', image);
  assert.equal(available.status, 'available');
  const inspection = await images.inspect(available.resourceId);
  assert.ok(inspection.candidate?.source.kind === 'bytes');
  assert.deepEqual(Buffer.from(inspection.candidate.source.bytes), ONE_PIXEL_PNG);
  const elsewhere = join(root, 'elsewhere.png');
  await writeFile(elsewhere, ONE_PIXEL_PNG);
  await rm(image);
  await symlink(elsewhere, image);
  await assert.rejects(images.inspect(available.resourceId), /codex_generated_image_not_regular/u);
});
