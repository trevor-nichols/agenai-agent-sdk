// ------------------------------------------------------------------------------------------------
//                servedModel.ts - Attribute a live smoke's completed reply to its persisted OpenCode model
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';

import { nativeId, nativeRecord } from '../../src/node/events/types.js';
import { decodeOpenCodeNative, type OpenCodeNative } from '../../src/node/raw.js';
import { readBounded } from '../../src/node/transport/answers.js';
import { apiKey, type liveTurn } from './support.js';

const MAX_OBSERVED_FRAME_CHARS = 1_048_576;

/** Forward the original bytes and keep only a bounded observation copy of an incomplete frame. */
function observeFrames(body: ReadableStream<Uint8Array>, observe: (frame: string) => void): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder();
  let frame: string | undefined = '';
  let tail = '';
  const append = (text: string) => {
    if (frame !== undefined) frame = frame.length + text.length <= MAX_OBSERVED_FRAME_CHARS ? frame + text : undefined;
  };
  return body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      controller.enqueue(chunk);
      const text = tail + decoder.decode(chunk, { stream: true });
      let start = 0;
      for (const delimiter of text.matchAll(/\r?\n\r?\n/gu)) {
        append(text.slice(start, delimiter.index));
        if (frame !== undefined) observe(frame);
        frame = '';
        start = delimiter.index + delimiter[0].length;
      }
      // At most three characters of a delimiter can be waiting at a chunk boundary.
      const split = Math.max(start, text.length - 3);
      append(text.slice(start, split));
      tail = text.slice(split);
    },
  }));
}

/** Match the evidence on the reply we published to the native message OpenCode persisted. */
export function servedModel(expectedModel: string | undefined) {
  let prompt: { url: URL; sessionId: string; headers: Headers } | undefined;
  const textEnds = new Map<string, { sessionId: string; messageId: string }>();
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const match = /^\/api\/session\/([^/]+)\/prompt$/u.exec(url.pathname);
    if (match?.[1] && init?.method === 'POST') {
      prompt = { url, sessionId: decodeURIComponent(match[1]), headers: new Headers(init.headers) };
      textEnds.clear();
    }
    const response = await globalThis.fetch(input, init);
    if (url.pathname !== '/api/event' || !response.ok || !response.body) return response;
    return new Response(observeFrames(response.body, (frame) => {
      const data = frame.split(/\r?\n/u).filter((line) => line.startsWith('data:')).map((line) => line.slice(line.startsWith('data: ') ? 6 : 5)).join('\n');
      // The provider owns malformed-frame handling. The observer only keeps identities from completed text.
      let envelope: OpenCodeNative | undefined;
      try { if (data) envelope = decodeOpenCodeNative(data); } catch { /* The observer has no identity for this frame. */ }
      const event = nativeRecord(envelope);
      if (event?.type === 'session.text.ended') {
        const payload = nativeRecord(event.data);
        const eventId = nativeId(event.id);
        const sessionId = nativeId(payload?.sessionID);
        const messageId = nativeId(payload?.assistantMessageID);
        if (eventId && sessionId && messageId) textEnds.set(eventId, { sessionId, messageId });
      }
    }), { status: response.status, headers: response.headers });
  };

  return { fetch, async report(t: Pick<TestContext, 'diagnostic'>, result: Awaited<ReturnType<typeof liveTurn>>) {
    const end = result.events.at(-1);
    assert.ok(prompt && end?.type === 'turn.completed' && end.providerRefs?.conversationId === prompt.sessionId,
      'OpenCode completed a turn in the session whose prompt was observed');
    const sessionId = prompt.sessionId;
    // Teardown can end an unfinished item after a later reply. Choose by opening order before checking the end evidence.
    const lastReply = result.events.findLast((event) => event.type === 'item.started' && event.payload.itemKind === 'assistant_message'
      && event.providerRefs?.conversationId === sessionId);
    const reply = lastReply?.type === 'item.started' ? result.outputs.findLast((output) => output.kind === 'event'
      && output.event.type === 'item.completed' && output.event.payload.itemId === lastReply.payload.itemId
      && output.event.providerRefs?.conversationId === sessionId) : undefined;
    const evidence = reply?.kind === 'event' && reply.evidence?.source === 'session.text.ended' ? reply.evidence.data : undefined;
    const eventId = evidence && typeof evidence === 'object' && 'id' in evidence ? nativeId(evidence.id) : undefined;
    const assistant = eventId ? textEnds.get(eventId) : undefined;
    assert.ok(assistant?.sessionId === sessionId, 'OpenCode did not report the final reply’s native assistant message ID.');

    const url = new URL(prompt.url);
    url.pathname = url.pathname.replace(/\/prompt$/u, `/message/${encodeURIComponent(assistant.messageId)}`);
    const response = await globalThis.fetch(url, { headers: prompt.headers, redirect: 'manual', signal: AbortSignal.timeout(30_000) });
    assert.equal(response.status, 200, 'OpenCode returned its assistant message');
    let row: OpenCodeNative;
    try {
      row = decodeOpenCodeNative(await readBounded(response, 8 * 1_024 * 1_024, 'session.message.get'));
    } catch {
      throw new Error('OpenCode returned an unreadable assistant message.');
    }
    const message = nativeRecord(nativeRecord(row)?.data);
    assert.ok(message?.id === assistant.messageId, 'OpenCode returned a different assistant message from the completed reply');
    assert.ok(message.type === 'assistant' && typeof nativeRecord(message.time)?.completed === 'number',
      'OpenCode persisted a completed assistant message');
    const model = nativeRecord(message.model);
    const provider = model?.providerID;
    const id = model?.id;
    assert.ok(typeof provider === 'string' && typeof id === 'string' && /^[\w.-]+$/u.test(provider) && /^[\w./:@-]+$/u.test(id),
      'OpenCode named the provider and model on its completed assistant message');
    const name = `${provider}/${id}`;
    const key = apiKey();
    assert.ok(!key || !name.includes(key), 'the model identity contains no API key');
    assert.ok(expectedModel === undefined || name === expectedModel, 'OpenCode served a different model from the configured model');
    t.diagnostic(`served model ${name}`);
  } };
}
