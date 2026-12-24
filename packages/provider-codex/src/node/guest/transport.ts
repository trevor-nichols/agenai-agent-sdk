// ------------------------------------------------------------------------------------------------
//                transport.ts - One bounded reader per guest stream, one native call at a time
// ------------------------------------------------------------------------------------------------

import type { Readable, Writable } from 'node:stream';
import { fields, GuestFailure, requireGuest, waitFor, type Fields } from './contract.js';

const acceptance = Buffer.from('{"kind":"accept"}\n');

/** Only an exact response after the identity, followed by EOF, commits the one decision. */
export function hostDecision(input: Readable, lifetime: AbortController) {
  const accepted = Promise.withResolvers<void>();
  let offered = false;
  let received = 0;
  const cancel = () => lifetime.abort(new GuestFailure('cancelled'));
  input.on('error', cancel);
  input.on('data', (chunk: Buffer) => {
    if (!offered || !acceptance.subarray(received, received + chunk.length).equals(chunk)) cancel();
    else received += chunk.length;
  });
  input.once('end', () => {
    if (received === acceptance.length) accepted.resolve();
    else cancel();
  });
  input.once('close', () => { if (!input.readableEnded) cancel(); });
  return (offer: () => void) => {
    lifetime.signal.throwIfAborted();
    requireGuest(!offered);
    offered = true;
    offer();
    return waitFor(lifetime.signal, accepted.promise);
  };
}

const frameLimit = 1024 * 1024;
const streamLimit = 8 * frameLimit;

type Receiver = (frame: Fields) => void;

function readFrames(stdout: Readable, stderr: Readable, lifetime: AbortController, receive: Receiver) {
  const buffer = Buffer.alloc(frameLimit);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let buffered = 0;
  let total = 0;
  let count = 0;
  const fail = () => lifetime.abort(new GuestFailure());
  stderr.on('error', fail);
  stderr.on('data', (chunk: Buffer) => {
    total += chunk.length;
    if (total > streamLimit) fail();
  });
  stdout.on('error', fail);
  stdout.on('end', () => { if (buffered) fail(); });
  stdout.on('data', (chunk: Buffer) => {
    if (lifetime.signal.aborted) return;
    try {
      total += chunk.length;
      requireGuest(total <= streamLimit);
      let offset = 0;
      while (offset < chunk.length) {
        const newline = chunk.indexOf(10, offset);
        const end = newline === -1 ? chunk.length : newline;
        requireGuest(buffered + end - offset <= frameLimit);
        buffered += chunk.copy(buffer, buffered, offset, end);
        if (newline === -1) return;
        requireGuest(++count <= 8192);
        receive(fields(JSON.parse(decoder.decode(buffer.subarray(0, buffered)))));
        offset = end + 1;
        buffered = 0;
      }
    } catch (error) {
      lifetime.abort(error instanceof GuestFailure ? error : new GuestFailure());
    }
  });
}

export function loginFailure(detail: unknown): GuestFailure {
  if (typeof detail === 'string') {
    if (/device[\w -]*(?:disabled|not enabled|not available|not supported)/iu.test(detail.slice(0, 1024))) {
      return new GuestFailure('device_disabled');
    }
    if (/expired|timed out/iu.test(detail.slice(0, 1024))) return new GuestFailure('expired');
  }
  return new GuestFailure();
}

interface NativeStreams {
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr: Readable;
}

export function nativeChannel(streams: NativeStreams, lifetime: AbortController) {
  let sequence = 0;
  let pending: { method: string; receive: Receiver } | undefined;
  let observe: ((method: string, params: Fields) => void) | undefined;
  const { signal } = lifetime;
  const send = (message: Fields) => {
    signal.throwIfAborted();
    streams.stdin.write(JSON.stringify(message) + '\n');
  };
  streams.stdin.on('error', () => lifetime.abort(new GuestFailure()));
  readFrames(streams.stdout, streams.stderr, lifetime, (frame) => {
    if ('method' in frame) {
      // This single-purpose guest cannot answer native approval or tool requests.
      requireGuest(typeof frame.method === 'string' && !('id' in frame) && !('result' in frame) && !('error' in frame));
      const { method } = frame;
      if (method === 'error') throw new GuestFailure();
      if (method === 'account/login/completed' || method === 'turn/completed'
        || method === 'item/started' || method === 'item/completed' || method === 'turn/started') {
        requireGuest(observe);
        observe(method, fields(frame.params));
      }
      return;
    }
    requireGuest(pending && frame.id === sequence);
    if ('error' in frame) {
      const error = fields(frame.error);
      if (error.code === -32601) throw new GuestFailure('unavailable');
      if (pending.method === 'account/login/start') throw loginFailure(error.message);
      throw new GuestFailure();
    }
    pending.receive(fields(frame.result));
    pending = undefined;
  });
  return {
    signal,
    async call(method: string, params?: Fields) {
      requireGuest(!pending);
      const response = Promise.withResolvers<Fields>();
      pending = { method, receive: response.resolve };
      send({ id: ++sequence, method, params });
      return waitFor(signal, response.promise);
    },
    initialized() { send({ method: 'initialized', params: {} }); },
    observe(listener?: typeof observe) { observe = listener; },
  };
}

export type NativeChannel = ReturnType<typeof nativeChannel>;
