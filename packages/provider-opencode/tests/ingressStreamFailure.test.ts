// ------------------------------------------------------------------------------------------------
//                ingressStreamFailure.test.ts - A broken attached stream publishes what it read before failing
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import type { OpenCodeDiagnostic } from '../src/node/index.js';
import { openCodeSyntheticTurn, openCodeTurn, OPENCODE_TEST_SESSION, until } from './support/harness.js';
import { BACKGROUND_SERVICE_UNTRACED } from './support/outputProtection.js';
import { createIngressHarness } from './support/ingressHarness.js';

test('a broken attached stream waits for the paused reader, publishes every frame it read, then reports the failure', async () => {
  const bodyFailure = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>();
  // Deltas the stream handed on, and how many the last chunk held: the stream reads one chunk past what its reader took.
  let [pulled, last, quiet] = [0, 0, 0];
  const decoder = new TextDecoder();
  const disconnect: typeof fetch = async (input, init) => {
    const response = await fetch(input, init);
    if (!String(input).includes('/api/event') || !response.body) return response;
    const native = response.body.getReader();
    const body = new ReadableStream<Uint8Array>({
      start(controller) { bodyFailure.resolve(controller); },
      async pull(controller) {
        const next = await native.read();
        if (next.done) controller.close();
        else {
          last = decoder.decode(next.value, { stream: true }).split('"session.text.delta"').length - 1;
          pulled += last;
          quiet = 0;
          controller.enqueue(next.value);
        }
      },
      cancel: () => native.cancel(),
    });
    return new Response(body, { status: response.status, headers: response.headers });
  };
  const sessionID = OPENCODE_TEST_SESSION;
  const text = { sessionID, assistantMessageID: 'msg_broken_stream', ordinal: 0 };
  const diagnostics: OpenCodeDiagnostic[] = [];
  const harness = await createIngressHarness({ events: [openCodeSyntheticTurn([
    { event: { type: 'session.text.started', data: text } },
    ...Array.from('abcdefgh', (delta) => ({ event: { type: 'session.text.delta', data: { ...text, delta } } })),
    { event: { type: 'session.inbox.delivered', data: { sessionID, inboxID: 'msg_stream_failure_sent' } } },
  ]).slice(0, -1)] }, { limits: { maximumItems: 6 },
    options: { fetch: disconnect, onDiagnostic: (diagnostic) => { if (diagnostic.reasonCode !== BACKGROUND_SERVICE_UNTRACED) diagnostics.push(diagnostic); } } });
  try {
    const session = await harness.createSession();
    const reader = session.startTurn(openCodeTurn('Work')).outputs[Symbol.asyncIterator]();
    try {
      const first = await reader.next();
      assert.equal(first.value?.kind === 'event' && first.value.event.type, 'turn.started');
      await until(() => harness.server.requests().some((entry) => entry.inboxID === 'msg_stream_failure_sent'), 'OpenCode to fill the queue');
      // The queue is full once the provider stops reading: nothing more reaches the stream for a while.
      await until(() => pulled > 0 && (quiet += 1) >= 10, 'the provider to stop reading at its queue\'s bound');
      const read = pulled - last;
      (await bodyFailure.promise).error(new Error('scripted connection failure'));
      await delay(150);
      assert.equal(diagnostics.length, 0, 'the failure waits behind the frames the paused reader has not taken');

      let text = '';
      await assert.rejects((async () => {
        for (let next = await reader.next(); !next.done; next = await reader.next()) {
          if (next.value.kind === 'event' && next.value.event.type === 'content.delta') text += next.value.event.payload.delta;
        }
      })(), { name: 'ProviderTurnUncertaintyError' });
      // Every delta the provider took before the failure is published, in order (the chunk the stream still held is lost
      // with the connection).
      assert.ok(text.length >= read && 'abcdefgh'.startsWith(text), `${text}, having taken ${read}`);
      assert.deepEqual(diagnostics.map((diagnostic) => diagnostic.reasonCode), ['opencode_event_stream_failed']);
    } finally {
      await reader.return?.();
    }
  } finally {
    await harness.dispose();
  }
});
