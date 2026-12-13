// ------------------------------------------------------------------------------------------------
//                imageInput.test.ts - Turn and steering images reach Codex as localImage inputs (MS007-D3) - Dependencies: codexHarness, protocolSession
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { crc32, deflateSync } from 'node:zlib';

import { parseAgentTurnId, type AgentTurnInputPart } from '@agen-ai/agent-protocol';

import { codexSessionInput, createCodexTestInstance } from './support/codexHarness.js';
import { providerOutputIterator, readProviderOutputs } from './support/providerExecutionReader.js';
import {
  canonicalEvents,
  completeNativeTurn,
  createProtocolSessionProcess,
  protocolTurn,
  sentParams,
  startNativeTurn,
} from './support/protocolSession.js';

// ------------------------------------------------------------------------------------------------
//                Fixtures
// ------------------------------------------------------------------------------------------------

const THREAD = 'thread-images';
/** Codex's run-image bounds (MS007-D3): 6 images, 10 MiB each, 6,000 px per side. */
const CODEX_MAX_IMAGES = 6;
const CODEX_MAX_IMAGE_BYTES = 10 * 1_024 * 1_024;
const CODEX_MAX_SIDE_PIXELS = 6_000;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

interface PngShape {
  readonly widthPixels?: number;
  readonly heightPixels?: number;
  /** Stores the pixels uncompressed, so the file is as large as its pixel data. */
  readonly stored?: boolean;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.byteLength);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

/** A real 8-bit grayscale PNG, so the provider's file verification accepts it. */
function grayscalePng({ widthPixels = 1, heightPixels = 1, stored = false }: PngShape): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(widthPixels, 0);
  header.writeUInt32BE(heightPixels, 4);
  header[8] = 8;
  const rows = deflateSync(Buffer.alloc((widthPixels + 1) * heightPixels), { level: stored ? 0 : 6 });
  return Buffer.concat([PNG_SIGNATURE, pngChunk('IHDR', header), pngChunk('IDAT', rows), pngChunk('IEND', Buffer.alloc(0))]);
}

/** Writes the PNG in the session's directory and describes it as the runtime's `local_file` image part. */
async function imagePart(directory: string, name: string, shape: PngShape = {}): Promise<AgentTurnInputPart> {
  const bytes = grayscalePng(shape);
  const path = join(directory, name);
  await writeFile(path, bytes);
  return { type: 'image', source: {
    type: 'local_file', path, mediaType: 'image/png', byteSize: bytes.byteLength,
    widthPixels: shape.widthPixels ?? 1, heightPixels: shape.heightPixels ?? 1,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  } };
}

const localImage = (part: AgentTurnInputPart) => {
  assert.ok(part.type === 'image' && part.source.type === 'local_file');
  return { type: 'localImage', path: part.source.path };
};

/** A session whose turns Codex starts and completes at once; steering is answered and ends the active turn. */
async function imageSession(t: TestContext, completeOnStart: boolean) {
  const codex = createProtocolSessionProcess({
    threadId: THREAD,
    onTurnStart(process, id, turn) {
      startNativeTurn(process, id, THREAD, `turn-${turn}`);
      if (completeOnStart) completeNativeTurn(process, THREAD, `turn-${turn}`);
    },
    onMessage(process, message) {
      if (!('method' in message) || message.method !== 'turn/steer' || !('id' in message)) return;
      process.push({ id: message.id, result: { turnId: 'turn-1' } });
      // Codex records steered input in the running turn as a user message carrying the steer's client id.
      process.push({ method: 'item/completed', params: { threadId: THREAD, turnId: 'turn-1', item: {
        type: 'userMessage', id: 'steered-input', content: message.params?.input ?? [], clientId: message.params?.clientUserMessageId ?? null,
      } } });
      completeNativeTurn(process, THREAD, 'turn-1');
    },
  });
  const harness = await createCodexTestInstance({ processes: [codex] });
  t.after(() => harness.dispose());
  const session = await harness.adapter.createSession(codexSessionInput(harness));
  return { codex, harness, session };
}

// ------------------------------------------------------------------------------------------------
//                Turn Images
// ------------------------------------------------------------------------------------------------

test('a turn sends its text and images to Codex as localImage inputs in the order the user gave them', async (t) => {
  const { codex, harness, session } = await imageSession(t, true);
  const before = await imagePart(harness.workingDirectory, 'before.png');
  const after = await imagePart(harness.workingDirectory, 'after.png', { widthPixels: 2 });
  const text: AgentTurnInputPart = { type: 'text', text: 'Compare these two screenshots.' };

  const events = canonicalEvents(await Array.fromAsync(readProviderOutputs(
    session.startTurn(protocolTurn('codex-image-turn', [text, before, after])).outputs)));

  assert.equal(events.at(-1)?.type, 'turn.completed');
  assert.deepEqual(sentParams(codex, 'turn/start').map((params) => params.input), [[
    { type: 'text', text: 'Compare these two screenshots.' }, localImage(before), localImage(after),
  ]]);
});

test("a turn beyond Codex's image bounds fails before Codex is prompted, and one at the bounds reaches Codex", async (t) => {
  const { codex, harness, session } = await imageSession(t, true);
  const text: AgentTurnInputPart = { type: 'text', text: 'Describe these.' };
  const images = (count: number) => Promise.all(Array.from({ length: count }, (_, index) =>
    imagePart(harness.workingDirectory, `image-${index}.png`)));
  const tooLarge = await imagePart(harness.workingDirectory, 'too-large.png', { widthPixels: 3_300, heightPixels: 3_200, stored: true });
  assert.ok(tooLarge.type === 'image' && tooLarge.source.byteSize > CODEX_MAX_IMAGE_BYTES);

  for (const [parts, reason] of [
    [[text, ...await images(CODEX_MAX_IMAGES + 1)], /image count exceeds the declared limit/u],
    [[text, tooLarge], /an image exceeds the declared byte limit/u],
    [[text, await imagePart(harness.workingDirectory, 'too-wide.png', { widthPixels: CODEX_MAX_SIDE_PIXELS + 1 })],
      /dimension or pixel limit/u],
  ] as const) {
    assert.throws(() => session.startTurn(protocolTurn('codex-image-over-bounds', parts)),
      { code: 'input_capability_mismatch', message: reason });
  }
  assert.deepEqual(sentParams(codex, 'turn/start'), []);

  const atBounds = [
    ...await images(CODEX_MAX_IMAGES - 1),
    await imagePart(harness.workingDirectory, 'widest.png', { widthPixels: CODEX_MAX_SIDE_PIXELS }),
  ];
  const events = canonicalEvents(await Array.fromAsync(readProviderOutputs(
    session.startTurn(protocolTurn('codex-image-at-bounds', [text, ...atBounds])).outputs)));
  assert.equal(events.at(-1)?.type, 'turn.completed');
  assert.deepEqual(sentParams(codex, 'turn/start').map((params) => params.input),
    [[{ type: 'text', text: 'Describe these.' }, ...atBounds.map(localImage)]]);
});

test('the instance configuration port reports the declared run-image capability without narrowing it', async (t) => {
  const harness = await createCodexTestInstance();
  t.after(() => harness.dispose());

  const declared = harness.instance.capabilities.input;
  assert.deepEqual(await harness.instance.configuration?.readInputCapability?.({ declared }), declared);
});

// ------------------------------------------------------------------------------------------------
//                Steering Images
// ------------------------------------------------------------------------------------------------

test('steering the active turn with an image sends Codex a localImage item in turn/steer', async (t) => {
  const { codex, harness, session } = await imageSession(t, false);
  const turnId = parseAgentTurnId('codex-image-steered-turn');
  const execution = session.startTurn(protocolTurn(turnId));
  const outputs = providerOutputIterator(execution.outputs);
  assert.equal((await outputs.next()).value?.kind, 'event');
  assert.equal(session.steering.kind, 'supported');
  if (session.steering.kind !== 'supported') return;
  const diagram = await imagePart(harness.workingDirectory, 'diagram.png');

  assert.deepEqual(await session.steering.steerTurn({
    turnId, parts: [{ type: 'text', text: 'Match this diagram.' }, diagram],
  }), { status: 'delivered' });

  const [steer] = sentParams(codex, 'turn/steer');
  assert.match(String(steer?.clientUserMessageId), /^agenai-steer-/u);
  assert.deepEqual(sentParams(codex, 'turn/steer'), [{
    threadId: THREAD,
    input: [{ type: 'text', text: 'Match this diagram.' }, localImage(diagram)],
    expectedTurnId: 'turn-1',
    clientUserMessageId: steer?.clientUserMessageId,
  }]);
  const events = canonicalEvents(await Array.fromAsync(readProviderOutputs(execution.outputs)));
  assert.equal(events.at(-1)?.type, 'turn.completed');
});
