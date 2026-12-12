// ------------------------------------------------------------------------------------------------
//                transport.ts - The application's `fetch`, changing what `opencode serve` sends before the provider reads it - Node test support
// ------------------------------------------------------------------------------------------------

import type { ObservedAnswer } from './positions.js';

type Json = Record<string, unknown>;

/** What a case changes in OpenCode's traffic. Each edit returns the native values it replaced. */
export interface TransportEdit {
  /** One event of the stream, in place; `written` gives the bodies of what the provider wrote to OpenCode so far. */
  readonly event?: (event: Json, written: () => readonly unknown[]) => readonly unknown[];
  /** Events sent after each event, as OpenCode would send kinds the provider does not know. */
  readonly after?: (event: Json) => readonly Json[];
  /** Server-sent-event fields written before each frame's `data:` line. */
  readonly frameFields?: string;
  /** One JSON answer's body, in place. */
  readonly answer?: (answer: ObservedAnswer) => readonly unknown[];
  /** An answer in place of OpenCode's, after OpenCode received and applied the request. */
  readonly respond?: (answer: ObservedAnswer) => Readonly<{ status: number; text: string; contentType: string }> | undefined;
}

export interface Transport {
  readonly fetch: typeof fetch;
  /** Every answer OpenCode gave, as it gave it, in order. */
  readonly answers: readonly ObservedAnswer[];
  /** Every event OpenCode sent, as it sent it, in order. */
  readonly events: readonly Json[];
  /** Every native value an edit replaced. */
  readonly replaced: readonly unknown[];
  /** How many events or answers an edit or a response replacement touched. */
  readonly touched: () => number;
  /** How many frames and answers reached the provider as other bytes than OpenCode sent. */
  readonly wire: () => number;
}

const NULL_BODY = new Set([101, 204, 205, 304]);

/** Each complete event frame through `edit`, with its delimiter; comments (heartbeats) pass unchanged. */
export function editFrames(body: ReadableStream<Uint8Array>, edit: (frame: string, delimiter: string) => string): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = '';
  return body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      buffer += decoder.decode(chunk, { stream: true });
      for (let boundary = /\r?\n\r?\n/u.exec(buffer); boundary; boundary = /\r?\n\r?\n/u.exec(buffer)) {
        const delimiter = boundary[0];
        const frame = buffer.slice(0, boundary.index);
        buffer = buffer.slice(boundary.index + delimiter.length);
        controller.enqueue(encoder.encode(frame.startsWith(':') ? frame + delimiter : edit(frame, delimiter)));
      }
    },
    flush(controller) {
      if (buffer) controller.enqueue(encoder.encode(buffer));
    },
  }));
}

/**
 * Forwards everything OpenCode sends, every member and frame field included, as the exact bytes it sent unless an edit
 * changed them; `wire` counts the frames and answers that reached the provider changed.
 */
export function createTransport(edit: TransportEdit = {}, base: typeof fetch = fetch, written: () => readonly unknown[] = () => []): Transport {
  const answers: ObservedAnswer[] = [];
  const events: Json[] = [];
  const replaced: unknown[] = [];
  let touched = 0;
  let wire = 0;
  const note = (values: readonly unknown[]) => {
    if (values.length) touched += 1;
    replaced.push(...values);
  };
  const deliver = (original: string, delivered: string) => {
    if (delivered !== original) wire += 1;
    return delivered;
  };
  const frame = (text: string, delimiter: string): string => {
    const lines = text.split('\n');
    const at = lines.findIndex((line) => line.startsWith('data: '));
    if (at < 0) return text + delimiter;
    const sent = lines[at]!.slice('data: '.length);
    const event = JSON.parse(sent) as Json;
    events.push(structuredClone(event));
    if (edit.event) note(edit.event(event, written));
    const later = edit.after?.(event) ?? [];
    if (later.length) touched += 1;
    const data = JSON.stringify(event) === JSON.stringify(JSON.parse(sent)) ? sent : JSON.stringify(event);
    const own = lines.with(at, `${edit.frameFields ?? ''}data: ${data}`).join('\n');
    return deliver(text + delimiter, [own, ...later.map((entry) => `${edit.frameFields ?? ''}data: ${JSON.stringify(entry)}`)].map((entry) => entry + delimiter).join(''));
  };
  const transported: typeof fetch = async (input, init) => {
    const response = await base(input, init);
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname === '/api/event') {
      return response.body ? new Response(editFrames(response.body, frame), { status: response.status, headers: response.headers }) : response;
    }
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    const text = await response.text();
    let body: unknown;
    try { body = text && response.headers.get('content-type')?.includes('json') ? JSON.parse(text) : undefined; } catch { body = undefined; }
    const answer = { method, path: url.pathname, status: response.status, body };
    answers.push(structuredClone(answer));
    const replacement = edit.respond?.(answer);
    if (replacement) {
      touched += 1;
      if (replacement.status !== response.status) wire += 1;
      else deliver(text, replacement.text);
      return new Response(NULL_BODY.has(replacement.status) ? null : replacement.text,
        { status: replacement.status, headers: { 'content-type': replacement.contentType } });
    }
    const values = body === undefined || !edit.answer ? [] : edit.answer(answer);
    note(values);
    const out = deliver(text, JSON.stringify(answer.body) === JSON.stringify(body === undefined ? undefined : JSON.parse(text)) ? text : JSON.stringify(answer.body));
    return new Response(NULL_BODY.has(response.status) || !out ? null : out, { status: response.status, statusText: response.statusText, headers: response.headers });
  };
  return Object.freeze({ fetch: transported, answers, events, replaced, touched: () => touched, wire: () => wire });
}
