// ------------------------------------------------------------------------------------------------
//                replayWire.ts - Apply and observe mutations at the scripted Grok wire
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { Transform, Writable } from 'node:stream';
import type { GrokBuildProcess } from '@agen-ai/provider-grok-build/node';
import type { GrokBuildJson, GrokBuildPeerMessage } from '@agen-ai/provider-grok-build/testing';
import { leafAt, object, type CorpusFixture, type CorpusPath } from './nativeCorpus.js';

export type RecordedResponse = {
  readonly source: CorpusPath;
  readonly member: 'result' | 'error';
  readonly requestMethod: string;
  readonly requestIndex: number;
};
export const ADDITIVE_FIELD = 'fixture_additive_field';

export function recordedResponses(fixture: CorpusFixture): readonly RecordedResponse[] {
  const results: [source: CorpusPath, method: string, index?: number][] = [
    [['initialize'], 'initialize'],
    [['sessionNew'], 'session/new'],
    [['setReasoningEffort'], 'session/set_config_option'],
    [['fork', 'result'], '_x.ai/session/fork'],
    [['examples', 'exactNativeOutput'], '_x.ai/billing'],
    [['surface', 'steer'], '_x.ai/interject'],
    [['surface', 'skills'], '_x.ai/skills/list'],
    ...(fixture.sessionInfo ?? []).map((_, index): [CorpusPath, string, number] =>
      [['sessionInfo', index], '_x.ai/session/info', index]),
    ...(fixture.turn ?? []).flatMap((step, index): [CorpusPath, string][] =>
      'response' in step ? [[['turn', index, 'response'], 'session/prompt']] : []),
  ];
  return [
    ...results.filter(([source]) => leafAt(fixture, source) !== undefined)
      .map(([source, requestMethod, requestIndex = 0]) => ({ source, member: 'result' as const, requestMethod, requestIndex })),
    ...(fixture.promptError === undefined ? [] : [{
      source: ['promptError'], member: 'error' as const, requestMethod: 'session/prompt', requestIndex: 0,
    }]),
  ];
}

export type WireExpectation = { readonly value: string; readonly path: CorpusPath; readonly response?: RecordedResponse };

export function createReplayWire(options: {
  readonly additiveWire?: boolean;
  readonly fragmentCredential?: string;
  readonly promptError?: GrokBuildJson;
  readonly responseEnvelope?: { readonly response: RecordedResponse; readonly value: string };
  readonly wireMarker?: WireExpectation;
}) {
  const responseEnvelope = options.responseEnvelope;
  const target = responseEnvelope && JSON.stringify(responseEnvelope.response.source);
  const expected = options.wireMarker ?? (responseEnvelope && { path: [ADDITIVE_FIELD], value: responseEnvelope.value });
  const expectedResponse = responseEnvelope?.response ?? options.wireMarker?.response;
  const credential = options.fragmentCredential && Buffer.from(options.fragmentCredential);
  let observed = false;
  let misplaced = false;
  let targetedReply: GrokBuildPeerMessage['id'];
  let selectedReply = false;
  let nextConnection = 0;
  const markedReplies: { connection: number; id: unknown }[] = [];
  const matchingRequests: { connection: number; id: GrokBuildPeerMessage['id'] }[] = [];
  let envelopes = 0;

  function editResponse(frame: Record<string, GrokBuildJson>) {
    if (options.promptError !== undefined && object(object(frame.result)._meta).fixturePromptError === true) {
      delete frame.result;
      frame.error = options.promptError;
    }
    if (responseEnvelope && targetedReply !== undefined && frame.id === targetedReply
      && Object.hasOwn(frame, responseEnvelope.response.member)) {
      frame[ADDITIVE_FIELD] = responseEnvelope.value;
      targetedReply = undefined;
    }
    if (options.additiveWire) {
      envelopes += 1;
      frame.future_envelope_member = 'optional';
    }
    return frame;
  }

  function editStream() {
    return new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        const rewrite = options.promptError !== undefined || options.additiveWire || targetedReply !== undefined;
        const bytes = rewrite ? Buffer.from(chunk.toString().trimEnd().split('\n')
          .map((line) => JSON.stringify(editResponse(JSON.parse(line) as Record<string, GrokBuildJson>))).join('\n') + '\n') : chunk;
        if (!credential) { callback(null, bytes); return; }
        let from = 0;
        for (let start = bytes.indexOf(credential); start >= 0; start = bytes.indexOf(credential, from)) {
          if (start > from) this.push(bytes.subarray(from, start));
          for (let at = start; at < start + credential.length; at += 1) this.push(bytes.subarray(at, at + 1));
          from = start + credential.length;
        }
        callback(null, bytes.subarray(from));
      },
    });
  }

  function observeStream(probe: WireExpectation, connection: number) {
    let tail: Buffer = Buffer.alloc(0);
    return new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        const bytes = tail.length > 0 ? Buffer.concat([tail, chunk]) : chunk;
        let start = 0;
        for (let end = bytes.indexOf(10); end >= 0; end = bytes.indexOf(10, start)) {
          const frame = bytes.subarray(start, end);
          if (frame.includes(probe.value)) {
            const message = object(JSON.parse(frame.toString()));
            if (leafAt(message, probe.path) === probe.value) {
              observed = true;
              if (expectedResponse) markedReplies.push({ connection, id: message.id });
            } else misplaced = true;
          }
          start = end + 1;
        }
        tail = bytes.subarray(start);
        callback(null, chunk);
      },
    });
  }

  function observeRequests(destination: Writable, connection: number) {
    return new Writable({
      write(frame: Buffer, _encoding, callback) {
        const { id, method } = JSON.parse(frame.toString()) as GrokBuildPeerMessage;
        destination.write(frame, (error) => {
          if (!error && method === expectedResponse?.requestMethod) matchingRequests.push({ id, connection });
          callback(error);
        });
      },
    });
  }

  const editsWire = Boolean(options.additiveWire || credential || options.promptError !== undefined || responseEnvelope);
  return {
    needed: editsWire || expected !== undefined,
    correlateResponse(id: GrokBuildPeerMessage['id'], source: CorpusPath) {
      if (!selectedReply && id !== undefined && target === JSON.stringify(source)) {
        targetedReply = id;
        selectedReply = true;
      }
    },
    apply(child: GrokBuildProcess): GrokBuildProcess {
      const connection = nextConnection++;
      const edited = editsWire ? child.stdout.pipe(editStream()) : child.stdout;
      const stdout = expected ? edited.pipe(observeStream(expected, connection)) : edited;
      const stdin = expectedResponse ? observeRequests(child.stdin, connection) : child.stdin;
      return { ...child, stdin, stdout };
    },
    assertObserved() {
      if (expected) assert.ok(observed && !misplaced, `Parity mutation never reached the provider wire at ${expected.path.join('.')}.`);
      if (expectedResponse) {
        // Capture outbound frames independently. Different native processes can reuse an ID.
        const { requestMethod, requestIndex } = expectedResponse;
        const request = matchingRequests[requestIndex];
        assert.notEqual(request?.id, undefined, `The recorded ${requestMethod} request was not sent.`);
        assert.deepEqual(markedReplies, [request], 'Parity mutation reached the wrong JSON-RPC reply.');
      }
    },
    envelopes: () => envelopes,
  };
}
