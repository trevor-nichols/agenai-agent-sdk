// ------------------------------------------------------------------------------------------------
//                imageInput.test.ts - Verified local images over Grok's native ACP input
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';

import type { AgentImageInputPart } from '@agen-ai/agent-protocol';
import type { GrokBuildJson } from '@agen-ai/provider-grok-build/testing';

import { createGrokBuildAdapterHarness, grokBuildTurnCommand } from './support/grokBuildAdapterTestHarness.js';

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

for (const advertised of [true, false]) {
  test(advertised
    ? 'Grok receives member images as ACP image blocks in member order when its initialize advertises them'
    : 'Grok never receives an image prompt when its initialize did not advertise image input', async (t) => {
    const harness = createGrokBuildAdapterHarness('scripted', [], [], { script: {
      initialize(recorded) {
        const capabilities = recorded.agentCapabilities as Record<string, GrokBuildJson>;
        return { ...recorded, agentCapabilities: { ...capabilities, promptCapabilities: { image: advertised } } };
      },
    } });
    t.after(harness.cleanup);
    const paths = [join(harness.workspaceRoot, 'one.png'), join(harness.workspaceRoot, 'two.png')];
    const bytes = Buffer.from(PNG, 'base64');
    await Promise.all(paths.map((path) => writeFile(path, bytes)));
    const [first, second] = paths.map((path): AgentImageInputPart => ({ type: 'image', source: {
      type: 'local_file', path, sha256: createHash('sha256').update(bytes).digest('hex'),
      byteSize: bytes.length, mediaType: 'image/png', widthPixels: 1, heightPixels: 1,
    } }));
    assert.ok(first && second);
    const one = { type: 'text', text: 'Compare ' } as const;
    const two = { type: 'text', text: ' with ' } as const;
    const execution = await harness.startTurn({ ...grokBuildTurnCommand(), parts: [one, first, two, second] });
    if (advertised) {
      const outputs = await Array.fromAsync(execution.outputs);
      assert.deepEqual(outputs.flatMap((output) => output.kind === 'event' && output.event.type === 'turn.completed'
        ? [output.event.payload.outcome] : []), ['completed']);
      const image = { type: 'image', mimeType: 'image/png', data: PNG };
      const prompt = harness.peer.received.find(({ method }) => method === 'session/prompt');
      assert.deepEqual((prompt?.params as { prompt?: unknown } | undefined)?.prompt, [one, image, two, image]);
    } else {
      await assert.rejects(Array.fromAsync(execution.outputs), (error) =>
        error instanceof Error && ('reasonCode' in error && error.reasonCode === 'grok_build_image_input_unadvertised'
          || error.message.includes('grok_build_image_input_unadvertised')));
      assert.deepEqual(harness.peer.received.filter(({ method }) => method === 'session/prompt'), []);
    }
  });
}
