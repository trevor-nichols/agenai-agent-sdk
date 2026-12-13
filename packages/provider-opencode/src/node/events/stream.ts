// ------------------------------------------------------------------------------------------------
//                stream.ts - OpenCode's `/api/event` server-sent events, bounded and tolerant - fetch
// ------------------------------------------------------------------------------------------------

import { OPENCODE_EVENT_FRAME_MAX_BYTES, OPENCODE_EVENT_SILENCE_MS } from '../constants.js';
import { decodeOpenCodeNative, type OpenCodeNative } from '../raw.js';
import { OpenCodeTransportError, type OpenCodeHttpClient } from '../transport/client.js';
import type { OpenCodeEventPolicy } from './eventPolicy.js';

// ------------------------------------------------------------------------------------------------
//                Contracts
// ------------------------------------------------------------------------------------------------

/** The OpenCode envelope fields the provider consumes. */
export interface OpenCodeEvent {
  readonly id?: string;
  readonly type: string;
  readonly created?: number;
  readonly data: Readonly<Record<string, OpenCodeNative | undefined>>;
  readonly location?: Readonly<{ directory: string }>;
}

/** Receives admitted events in wire order. */
export type OpenCodeEventSink = (event: OpenCodeEvent) => void | Promise<void>;

export interface OpenCodeEventStream {
  /** Settles once OpenCode sent `server.connected`. */
  readonly ready: Promise<void>;
  /** Reports a failure after the last read has been handed to ingress. */
  readonly failure: Promise<Error>;
  /**
   * Nothing is delivered from its stop on. With `drain`, what OpenCode still writes is read to its end, delivered to no
   * one (a spawned OpenCode stopping: its exit, its output read, settles what it left unanswered); without, reading ends now.
   */
  readonly stop: (options?: Readonly<{ drain: true }>) => Promise<void>;
  readonly drained: Promise<void>;
  /** Settles once OpenCode's output was read to its end: its stream ended or broke on OpenCode's side, never by a stop that let it go. */
  readonly outputEnded: Promise<void>;
  readonly backpressured: () => boolean;
}

export interface OpenOpenCodeEventStreamInput {
  readonly client: Pick<OpenCodeHttpClient, 'openEvents'>;
  /** Receives only the events `policy` admits. */
  readonly onEvent: OpenCodeEventSink;
  readonly policy: OpenCodeEventPolicy;
  readonly silenceMs?: number;
}

// ------------------------------------------------------------------------------------------------
//                Frames
// ------------------------------------------------------------------------------------------------

/** Each event's frame, in bytes, as it arrived: what holding the event costs. */
const FRAME_BYTES = new WeakMap<object, number>();
export const openCodeEventBytes = (event: object): number => FRAME_BYTES.get(event) ?? 0;

function parseEvent(frame: string, policy: OpenCodeEventPolicy): OpenCodeEvent | undefined {
  const data = frame.split(/\r?\n/u).filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(line.startsWith('data: ') ? 6 : 5)).join('\n');
  if (!data) return undefined;
  let value: OpenCodeNative;
  try { value = decodeOpenCodeNative(data); } catch { return undefined; }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Readonly<Record<string, OpenCodeNative | undefined>>;
  if (typeof record.type !== 'string' || record.type.length === 0 || record.type.length > 160) return undefined;
  policy.observeEnvelope(record.type, record);
  const payload = record.data && typeof record.data === 'object' && !Array.isArray(record.data) ? record.data : {};
  const location = record.location && typeof record.location === 'object' && 'directory' in record.location
    && typeof record.location.directory === 'string' ? { directory: record.location.directory } : undefined;
  return Object.freeze({
    ...(location ? { location: Object.freeze(location) } : {}),
    ...(typeof record.id === 'string' ? { id: record.id } : {}),
    type: record.type,
    ...(typeof record.created === 'number' && Number.isFinite(record.created) ? { created: record.created } : {}),
    data: payload as Readonly<Record<string, OpenCodeNative | undefined>>,
  });
}

const FRAME_CAPACITY = Symbol('OpenCode SSE frame capacity');

/** Scans each read once and retains only the bytes of a frame that spans reads. */
function openCodeFrames() {
  const decoder = new TextDecoder();
  let fragments: Uint8Array[] = [];
  let pending = 0;
  let tail: number[] = [];

  function* read(chunk: Uint8Array): Iterable<string | typeof FRAME_CAPACITY> {
    const bytes = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    let start = 0;
    const at = (index: number) => index < 0 ? tail.at(index) : index >= start ? bytes[index] : undefined;
    for (let newline = bytes.indexOf(10); newline >= 0; newline = bytes.indexOf(10, newline + 1)) {
      const lastLine = at(newline - 1) === 13 ? newline - 1 : newline;
      if (at(lastLine - 1) !== 10) continue;
      const end = newline + 1;
      const separator = at(lastLine - 2) === 13 ? lastLine - 2 : lastLine - 1;
      const length = pending + separator - start;
      const frame = length > OPENCODE_EVENT_FRAME_MAX_BYTES
        ? FRAME_CAPACITY
        : decoder.decode(fragments.length
          ? Buffer.concat([...fragments, bytes.subarray(start, end)]).subarray(0, length)
          : bytes.subarray(start, separator));
      fragments = [];
      pending = 0;
      tail = [];
      start = end;
      yield frame;
    }
    if (start === bytes.length) return;
    const rest = bytes.subarray(start);
    pending += rest.length;
    // Up to three bytes at the end can still form part of the delimiter.
    if (pending > OPENCODE_EVENT_FRAME_MAX_BYTES + 3) {
      yield FRAME_CAPACITY;
      return;
    }
    fragments.push(rest);
    tail = rest.length >= 3 ? Array.from(rest.subarray(-3)) : [...tail, ...rest].slice(-3);
  }

  return { read, hasFragment: () => pending > 0 };
}

// ------------------------------------------------------------------------------------------------
//                Stream
// ------------------------------------------------------------------------------------------------

/** Unparseable frames are skipped and unknown event types go to the policy; neither is fatal. */
export function openOpenCodeEventStream(input: OpenOpenCodeEventStreamInput): OpenCodeEventStream {
  const silenceMs = input.silenceMs ?? OPENCODE_EVENT_SILENCE_MS;
  const controller = new AbortController();
  const halted = new AbortController();
  const ready = Promise.withResolvers<void>();
  const failure = Promise.withResolvers<Error>();
  void ready.promise.catch(() => undefined);
  let failureReason: Error | undefined;
  let connected = false;
  let backpressured = false;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let silence: ReturnType<typeof setTimeout> | undefined;
  const stopReading = (reason?: Error) => {
    clearTimeout(silence);
    controller.abort(reason);
    void reader?.cancel().catch(() => undefined);
  };
  const fail = (error: unknown) => {
    if (halted.signal.aborted || failureReason) return;
    failureReason = error instanceof Error ? error : new OpenCodeTransportError('protocol_error', 'event.subscribe');
    stopReading(failureReason);
  };
  const armSilence = () => {
    clearTimeout(silence);
    silence = setTimeout(() => fail(new OpenCodeTransportError('timeout', 'event.silence')), silenceMs);
  };
  armSilence();
  const outputEnded = Promise.withResolvers<void>();
  const drained = (async () => {
    const frames = openCodeFrames();
    try {
      const body = await input.client.openEvents(controller.signal);
      reader = body.getReader();
      while (!controller.signal.aborted) {
        const next = await reader.read();
        if (next.done) {
          // A read our own cancel ended is no end of OpenCode's output.
          if (!controller.signal.aborted) outputEnded.resolve();
          fail(new OpenCodeTransportError('unavailable', 'event.closed'));
          break;
        }
        if (!controller.signal.aborted) armSilence();
        // A read made after a draining stop is delivered to no one; the frames of the read in hand still are.
        const delivering = !halted.signal.aborted;
        for (const frame of frames.read(next.value)) {
          if (frame === FRAME_CAPACITY) {
            if (halted.signal.aborted) input.policy.reportFraming('opencode_transport_capacity');
            else fail(new OpenCodeTransportError('capacity', 'event.frame'));
            continue;
          }
          const event = parseEvent(frame, input.policy);
          if (!event) continue;
          FRAME_BYTES.set(event, Buffer.byteLength(frame));
          if (!connected) {
            if (event.type !== 'server.connected') continue;
            connected = true;
            ready.resolve();
            continue;
          }
          if (!delivering || !input.policy.admit(event)) continue;
          const written = input.onEvent(event);
          // Explicit close can finish with the reader paused. A transport failure keeps the frame bound.
          if (written && !halted.signal.aborted) {
            clearTimeout(silence);
            backpressured = true;
            const stopped = Promise.withResolvers<void>();
            const onClose = () => stopped.resolve();
            halted.signal.addEventListener('abort', onClose, { once: true });
            try {
              await Promise.race([written, stopped.promise]);
            } finally {
              halted.signal.removeEventListener('abort', onClose);
              backpressured = false;
            }
            if (!controller.signal.aborted) armSilence();
          }
        }
      }
    } catch (error) {
      // Its connection broke, not let go here: nothing more of OpenCode's output can arrive on it.
      if (!controller.signal.aborted) outputEnded.resolve();
      fail(error);
    } finally {
      clearTimeout(silence);
      if (frames.hasFragment()) input.policy.reportFraming('opencode_event_fragment_discarded');
      await reader?.cancel().catch(() => undefined);
      if (failureReason) {
        ready.reject(failureReason);
        failure.resolve(failureReason);
      }
    }
  })();
  return Object.freeze({
    ready: ready.promise,
    drained,
    outputEnded: outputEnded.promise,
    backpressured: () => backpressured,
    failure: failure.promise,
    async stop(options?: Readonly<{ drain: true }>) {
      if (!halted.signal.aborted) {
        halted.abort();
        ready.reject(new OpenCodeTransportError('canceled', 'event.subscribe'));
      }
      if (options?.drain) return;
      stopReading();
      await drained;
    },
  });
}
