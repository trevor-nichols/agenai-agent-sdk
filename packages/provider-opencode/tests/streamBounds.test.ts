// ------------------------------------------------------------------------------------------------
//                streamBounds.test.ts - SSE frames stay within bounds, and published text is not retained (R7)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';

import type { OpenCodeDiagnostic } from '../src/node/index.js';
import { createTransport } from './support/transport.js';
import { createOpenCodeHarness, openCodeSyntheticTurn, openCodeTurn, OPENCODE_TEST_SESSION, runOpenCodeTurn, until } from './support/harness.js';
import { BACKGROUND_SERVICE_UNTRACED } from './support/outputProtection.js';

/** Delivers each event-stream frame as one chunk, as a proxy or a fast local socket may. */
const framePerChunkFetch: typeof fetch = async (input, init) => {
  const response = await fetch(input, init);
  if (!String(input).includes('/api/event') || !response.body) return response;
  let pending = new Uint8Array(0);
  const coalesce = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      const joined = new Uint8Array(pending.length + chunk.length);
      joined.set(pending);
      joined.set(chunk, pending.length);
      let start = 0;
      for (let index = 1; index < joined.length; index += 1) {
        if (joined[index - 1] === 10 && joined[index] === 10) {
          controller.enqueue(joined.slice(start, index + 1));
          start = index + 1;
        }
      }
      pending = joined.slice(start);
    },
  });
  return new Response(response.body.pipeThrough(coalesce), { status: response.status, headers: response.headers });
};

for (const { description, type, value } of [
  { description: '6.3 MB shell snapshot with escaped ESC bytes', type: 'session.shell.ended', value: '\x1b'.repeat(1_048_576) },
  { description: 'SSE frame above 8 MiB that publishes all its text', type: 'session.text.delta', value: 'd'.repeat(9 * 1_024 * 1_024) },
]) {
  test(`the provider admits the ${description}`, { timeout: 30_000 }, async () => {
    const part = { sessionID: OPENCODE_TEST_SESSION, assistantMessageID: 'msg_large_frame_text', ordinal: 0 };
    const diagnostics: OpenCodeDiagnostic[] = [];
    const transport = createTransport({ after(event) {
      return event.type === 'session.text.started' ? [{ type, data: type === 'session.shell.ended'
        ? { sessionID: part.sessionID, output: value } : { ...part, delta: value } }] : [];
    } });
    const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([
      { event: { type: 'session.text.started', data: part } },
      { event: { type: 'session.text.delta', data: { ...part, delta: 'after large frame' } } },
    ])] }, { options: { fetch: transport.fetch, onDiagnostic: (diagnostic) => { if (diagnostic.reasonCode !== BACKGROUND_SERVICE_UNTRACED) diagnostics.push(diagnostic); } } });
    try {
      const events = await runOpenCodeTurn(await harness.createSession(), openCodeTurn('Work'));
      const text = events.flatMap((event) => event.type === 'content.delta' ? [event.payload.delta] : []).join('');
      assert.equal(text.length, (type === 'session.text.delta' ? value.length : 0) + 'after large frame'.length);
      assert.equal(text, (type === 'session.text.delta' ? value : '') + 'after large frame');
      assert.deepEqual(events.flatMap((event) => event.type === 'turn.completed' ? [event.payload.outcome] : []), ['completed']);
      assert.deepEqual(diagnostics, []);
    } finally {
      await harness.dispose();
    }
  });
}

test('a frame above the 256 MiB safety ceiling reports capacity', { timeout: 60_000 }, async () => {
  const diagnostics: OpenCodeDiagnostic[] = [];
  const oversizedFetch: typeof fetch = async (input, init) => {
    const response = await framePerChunkFetch(input, init);
    if (!String(input).endsWith('/api/event') || !response.body) return response;
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    return new Response(response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        if (!decoder.decode(chunk).includes('session.text.started')) {
          controller.enqueue(chunk);
          return;
        }
        const frame = new Uint8Array(256 * 1_024 * 1_024 + 3).fill(120);
        frame.set(encoder.encode('data: '));
        frame.set(encoder.encode('\n\n'), frame.length - 2);
        controller.enqueue(frame);
      },
    })), { status: response.status, headers: response.headers });
  };
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([
    { event: { type: 'session.text.started', data: { sessionID: OPENCODE_TEST_SESSION, assistantMessageID: 'msg_over_safety', ordinal: 0 } } },
  ])] }, { options: { fetch: oversizedFetch, onDiagnostic: (diagnostic) => { if (diagnostic.reasonCode !== BACKGROUND_SERVICE_UNTRACED) diagnostics.push(diagnostic); } } });
  try {
    await assert.rejects(runOpenCodeTurn(await harness.createSession(), openCodeTurn('Work')), { name: 'ProviderTurnUncertaintyError' });
    await until(() => diagnostics.length > 0, 'the capacity diagnostic');
    assert.equal(diagnostics[0]?.reasonCode, 'opencode_transport_capacity');
  } finally {
    await harness.dispose();
  }
});

test('OpenCode\'s text publishes whole, however long, and the provider does not keep it once published', { timeout: 120_000 }, async () => {
  setFlagsFromString('--expose_gc');
  const gc = runInNewContext('gc') as () => void;
  const sessionID = OPENCODE_TEST_SESSION;
  const part = { sessionID, assistantMessageID: 'msg_bounded_text', ordinal: 0 };
  const delta = 'a'.repeat(1_024 * 1_024);
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([
    { event: { type: 'session.text.started', data: part } },
    ...Array.from({ length: 40 }, () => ({ event: { type: 'session.text.delta', data: { ...part, delta } } })),
    { event: { type: 'session.text.ended', data: part } },
  ])] });
  try {
    const session = await harness.createSession();
    gc();
    const before = process.memoryUsage().heapUsed;
    let growth = 0;
    let published = 0;
    const execution = session.startTurn(openCodeTurn('Write a lot'));
    for await (const output of execution.outputs) {
      if (output.kind !== 'event') continue;
      if (output.event.type === 'content.delta') published += Buffer.byteLength(output.event.payload.delta);
      if (output.event.type === 'item.completed' && output.event.payload.itemKind === 'assistant_message') {
        gc();
        growth = process.memoryUsage().heapUsed - before;
      }
    }
    assert.equal(published, 40 * delta.length, `published ${published} bytes`);
    assert.ok(growth < 16 * 1_024 * 1_024, `the turn still held ${Math.round(growth / 1_048_576)} MiB of OpenCode's 40 MiB of text`);
  } finally {
    await harness.dispose();
  }
});
