// ------------------------------------------------------------------------------------------------
//                servedModel.test.ts - The smoke reports only the model on its own completed reply
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { servedModel } from './live/servedModel.js';
import { collectOpenCodeTurn, createOpenCodeHarness, OPENCODE_TEST_SESSION, openCodeSyntheticTurn, openCodeTurn } from './support/harness.js';
import { createTransport } from './support/transport.js';

test('the live diagnostic rejects a stale reply, unreadable JSON and an unexpected model before logging it', async (t) => {
  const nativeFetch = globalThis.fetch;
  const expected = 'fixture-provider/fixture-model';
  const first = { id: 'msg_first_reply', type: 'assistant', time: { completed: 1 }, model: { providerID: 'fixture-provider', id: 'fixture-model' } };
  const second = { ...first, id: 'msg_second_reply', time: { completed: 2 } };
  const replies = (message: typeof first) => (latest: boolean) => Response.json({ data: latest ? [message] : message });
  let persisted = replies(first);
  const readbacks: string[] = [];
  t.mock.method(globalThis, 'fetch', (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const selected = /\/message(?:\/(msg_first_reply|msg_second_reply))?$/u.exec(url.pathname);
    if (!selected) return nativeFetch(input, init);
    readbacks.push(selected[1] ?? 'latest');
    return Promise.resolve(persisted(selected[1] === undefined));
  });
  const scene = (id: string, ordinal: number) => openCodeSyntheticTurn([{ event: { id: `evt_reply_${ordinal}`, type: 'session.text.ended',
    data: { sessionID: OPENCODE_TEST_SESSION, assistantMessageID: id, ordinal: 0, text: 'Done' } } }], `msg_prompt_${ordinal}`);
  const served = servedModel(expected);
  const harness = await createOpenCodeHarness({ events: [scene(first.id, 1), scene(second.id, 2)] }, { options: { fetch: served.fetch } });
  const messages: string[] = [];
  const reporter = { diagnostic: (message: string) => { messages.push(message); } };
  try {
    const session = await harness.createSession();
    await served.report(reporter, await collectOpenCodeTurn(session, openCodeTurn('First', '1')));
    const result = await collectOpenCodeTurn(session, openCodeTurn('Second', '2'));

    persisted = replies(first);
    await assert.rejects(served.report(reporter, result), { message: 'OpenCode returned a different assistant message from the completed reply' });
    persisted = () => new Response('synthetic-invalid-response');
    await assert.rejects(served.report(reporter, result), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, 'OpenCode returned an unreadable assistant message.');
      assert.equal(error.cause, undefined);
      return true;
    });
    persisted = replies({ ...second, model: { ...second.model, id: 'synthetic-unexpected-model' } });
    await assert.rejects(served.report(reporter, result), { message: 'OpenCode served a different model from the configured model' });
    assert.deepEqual(messages, [`served model ${expected}`]);

    persisted = replies(second);
    await served.report(reporter, result);
    assert.deepEqual(messages, [`served model ${expected}`, `served model ${expected}`]);
    assert.deepEqual(readbacks, [first.id, second.id, second.id, second.id, second.id]);
  } finally {
    await harness.dispose();
  }
});

test('an attributable interim message cannot stand in for a final reply without end evidence', async (t) => {
  const nativeFetch = globalThis.fetch;
  const interim = { sessionID: OPENCODE_TEST_SESSION, assistantMessageID: 'msg_interim', ordinal: 0 };
  const last = { ...interim, assistantMessageID: 'msg_final' };
  const readbacks: string[] = [];
  t.mock.method(globalThis, 'fetch', (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (!url.pathname.endsWith('/message/msg_interim')) return nativeFetch(input, init);
    readbacks.push(url.pathname);
    return Promise.resolve(Response.json({ data: { id: 'msg_interim', type: 'assistant', time: { completed: 1 },
      model: { providerID: 'fixture-provider', id: 'fixture-model' } } }));
  });
  const served = servedModel('fixture-provider/fixture-model');
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([
    { event: { id: 'evt_interim_end', type: 'session.text.ended', data: { ...interim, text: 'I will check.' } } },
    { event: { id: 'evt_final_start', type: 'session.text.started', data: last } },
    { event: { id: 'evt_final_delta', type: 'session.text.delta', data: { ...last, delta: 'Here is the final answer.' } } },
  ])] }, { options: { fetch: served.fetch } });
  const messages: string[] = [];
  try {
    const result = await collectOpenCodeTurn(await harness.createSession(), openCodeTurn('Answer'));
    const end = result.events.at(-1);
    assert.equal(end?.type === 'turn.completed' ? end.payload.outcome : undefined, 'completed');
    assert.deepEqual(result.events.flatMap((event) => event.type === 'content.delta' ? [event.payload.delta] : []),
      ['I will check.', 'Here is the final answer.']);
    await assert.rejects(served.report({ diagnostic: (message) => { messages.push(message); } }, result),
      { message: 'OpenCode did not report the final reply’s native assistant message ID.' });
    assert.deepEqual(readbacks, []);
    assert.deepEqual(messages, []);
  } finally {
    await harness.dispose();
  }
});

test('a comment preceding data in the same SSE frame does not hide the completed reply identity', async (t) => {
  const nativeFetch = globalThis.fetch;
  const feed = createTransport({ frameFields: ': fixture comment\r\n' }, nativeFetch);
  const readbacks: string[] = [];
  t.mock.method(globalThis, 'fetch', (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.pathname === '/api/event') return feed.fetch(input, init);
    if (!url.pathname.endsWith('/message/msg_commented')) return nativeFetch(input, init);
    readbacks.push(url.pathname);
    return Promise.resolve(Response.json({ data: { id: 'msg_commented', type: 'assistant', time: { completed: 1 },
      model: { providerID: 'fixture-provider', id: 'fixture-model' } } }));
  });
  const served = servedModel('fixture-provider/fixture-model');
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([
    { event: { id: 'evt_commented_end', type: 'session.text.ended',
      data: { sessionID: OPENCODE_TEST_SESSION, assistantMessageID: 'msg_commented', ordinal: 0, text: 'Done' } } },
  ])] }, { options: { fetch: served.fetch } });
  const messages: string[] = [];
  try {
    const result = await collectOpenCodeTurn(await harness.createSession(), openCodeTurn('Answer'));
    await served.report({ diagnostic: (message) => { messages.push(message); } }, result);
    assert.deepEqual(readbacks, [`/api/session/${OPENCODE_TEST_SESSION}/message/msg_commented`]);
    assert.deepEqual(messages, ['served model fixture-provider/fixture-model']);
  } finally {
    await harness.dispose();
  }
});

test('the provider receives an unfinished SSE frame chunk before the remaining bytes are available', async (t) => {
  let upstream: ReadableStreamDefaultController<Uint8Array> | undefined;
  const body = new ReadableStream<Uint8Array>({ start(controller) { upstream = controller; } });
  t.mock.method(globalThis, 'fetch', async () => new Response(body, { headers: { 'content-type': 'text/event-stream' } }));
  const response = await servedModel(undefined).fetch('http://127.0.0.1/api/event');
  assert.ok(upstream && response.body);
  const reader = response.body.getReader();
  const encoder = new TextEncoder();
  const first = encoder.encode('data: {"type":"server.connected",');
  const second = encoder.encode('"data":{}}\r\n\r\n');
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  try {
    upstream.enqueue(first);
    const missing = new Promise<never>((_, reject) => {
      watchdog = setTimeout(() => reject(new Error('The first SSE chunk stayed buffered while the delimiter was withheld.')), 2_000);
    });
    assert.equal((await Promise.race([reader.read(), missing])).value, first);
    upstream.enqueue(second);
    upstream.close();
    assert.equal((await reader.read()).value, second);
    assert.deepEqual(await reader.read(), { done: true, value: undefined });
  } finally {
    clearTimeout(watchdog);
    await reader.cancel();
  }
});
