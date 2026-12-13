// ------------------------------------------------------------------------------------------------
//                images.test.ts - Images as OpenCode prompt files, only for image models
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import type { AgentTurnInputPart } from '@agen-ai/agent-protocol';

import {
  createOpenCodeHarness,
  openCodeSelectedConfiguration,
  openCodeTurn,
  OPENCODE_TEST_SESSION,
  runOpenCodeTurn,
  select,
} from './support/harness.js';

const ONE_PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

function image(path: string): AgentTurnInputPart {
  return { type: 'image', source: { type: 'local_file', path, mediaType: 'image/png', byteSize: ONE_PIXEL_PNG.byteLength,
    widthPixels: 1, heightPixels: 1, sha256: createHash('sha256').update(ONE_PIXEL_PNG).digest('hex') } };
}

test('member images reach OpenCode as inline files in member order when its model takes images', async () => {
  const harness = await createOpenCodeHarness({ events: ['image-and-skill'] });
  try {
    const first = join(harness.root, 'first.png');
    writeFileSync(first, ONE_PIXEL_PNG);
    const session = await harness.createSession();
    const events = await runOpenCodeTurn(session, { ...openCodeTurn('What color?'),
      parts: [{ type: 'text', text: 'What single color is this?' }, image(first), image(first)] });
    assert.equal(events.at(-1)?.type, 'turn.completed');
    const prompt = harness.requests().find((entry) => entry.path === `/api/session/${OPENCODE_TEST_SESSION}/prompt`);
    const uri = `data:image/png;base64,${ONE_PIXEL_PNG.toString('base64')}`;
    assert.deepEqual(prompt?.body, { text: 'What single color is this?', files: [{ uri, name: 'image-1' }, { uri, name: 'image-2' }],
      metadata: { agenaiSubmission: prompt?.body?.metadata?.agenaiSubmission } });
    assert.match(String(prompt?.body?.metadata?.agenaiSubmission), /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u);
  } finally {
    await harness.dispose();
  }
});

for (const [label, configuration, link, reasonCode] of [
  ['a model OpenCode lists without image input', [{ key: 'model', optionId: 'opencode/big-pickle' }], false, 'opencode_image_input_unadvertised'],
  ['a symlinked image file', [], true, 'provider_image_file_unsafe'],
] as const) {
  test(`an image turn with ${label} fails before OpenCode is prompted`, async () => {
    const harness = await createOpenCodeHarness({ events: ['native-turn'] });
    try {
      const file = join(harness.root, 'image.png');
      writeFileSync(file, ONE_PIXEL_PNG);
      const path = link ? join(harness.root, 'linked.png') : file;
      if (link) symlinkSync(file, path);
      const session = await harness.createSession(openCodeSelectedConfiguration(configuration));
      const events = await runOpenCodeTurn(session, { ...openCodeTurn('Describe'), parts: [{ type: 'text', text: 'Describe' }, image(path)] },
        (request) => select(request, 'once'));
      const terminal = events.at(-1);
      assert.ok(terminal?.type === 'turn.completed' && terminal.payload.outcome === 'failed');
      assert.equal(terminal.payload.error?.code, reasonCode);
      assert.ok(!harness.requests().some((entry) => entry.path?.endsWith('/prompt')));
    } finally {
      await harness.dispose();
    }
  });
}
