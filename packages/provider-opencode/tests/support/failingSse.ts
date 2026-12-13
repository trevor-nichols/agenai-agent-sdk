// ------------------------------------------------------------------------------------------------
//                failingSse.ts - Controlled response reads for OpenCode transport failure tests
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';

import type { AgentEvent } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

import type { OpenCodeDiagnostic } from '../../src/node/index.js';
import { createOpenCodeAttachHarness } from './attachHarness.js';
import { ofType, openCodeSyntheticTurn, openCodeTurn, OPENCODE_TEST_SESSION, until } from './harness.js';
import { BACKGROUND_SERVICE_UNTRACED } from './outputProtection.js';
import { createIngressHarness } from './ingressHarness.js';

export type SseFailure = 'reset' | 'read error' | 'end of stream' | 'silence';

const sessionID = OPENCODE_TEST_SESSION;
const startup = openCodeSyntheticTurn([]).slice(0, -1);
const text = { sessionID, assistantMessageID: 'msg_failed_stream', ordinal: 0 };

export const startupFrames = Buffer.concat(startup.map((entry) => sseFrame(entry.event)));
export const textFrames = (deltas: readonly string[]) => [
  sseFrame({ type: 'session.text.started', data: text }),
  ...deltas.map((delta) => sseFrame({ type: 'session.text.delta', data: { ...text, delta } })),
];

function sseFrame(event: unknown): Buffer {
  return Buffer.from(`data: ${JSON.stringify(event)}\r\n\r\n`);
}

export function createFailingSse() {
  let demanded = Promise.withResolvers<void>();
  let chunk = Promise.withResolvers<Uint8Array>();
  let controller: ReadableStreamDefaultController<Uint8Array>;
  let canceled = false;
  const body = new ReadableStream<Uint8Array>({
    start(stream) {
      controller = stream;
      stream.enqueue(sseFrame({ type: 'server.connected', data: {} }));
    },
    async pull(stream) {
      demanded.resolve();
      stream.enqueue(await chunk.promise);
    },
    cancel() { canceled = true; },
  }, { highWaterMark: 0 });
  const transport: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    return url.pathname === '/api/event'
      ? new Response(body, { headers: { 'content-type': 'text/event-stream' } })
      : fetch(input, init);
  };
  return {
    fetch: transport,
    canceled: () => canceled,
    nextRead: () => demanded.promise,
    async write(bytes: Uint8Array) {
      await demanded.promise;
      const send = chunk.resolve;
      demanded = Promise.withResolvers<void>();
      chunk = Promise.withResolvers<Uint8Array>();
      send(bytes);
      await setImmediate();
    },
    fail(kind: SseFailure) {
      switch (kind) {
        case 'reset': controller.error(new TypeError('scripted socket reset')); break;
        case 'read error': {
          const { reject } = chunk;
          void demanded.promise.then(() => reject(new Error('scripted read failure')));
          break;
        }
        case 'end of stream': controller.close(); break;
        case 'silence': break;
      }
    },
  };
}

export async function withPausedFailureTurn(maximumItems: number | undefined, exercise: (turn: {
  readonly wire: ReturnType<typeof createFailingSse>;
  readonly output: AsyncIterator<AgentProviderOutput>;
  readonly diagnostics: readonly OpenCodeDiagnostic[];
}) => Promise<void>, silenceMs?: number): Promise<void> {
  const wire = createFailingSse();
  const diagnostics: OpenCodeDiagnostic[] = [];
  const scenario = { events: [startup] };
  const options = { fetch: wire.fetch, ...(silenceMs === undefined ? {} : { limits: { eventSilenceMs: silenceMs } }),
    onDiagnostic: (diagnostic: OpenCodeDiagnostic) => { if (diagnostic.reasonCode !== BACKGROUND_SERVICE_UNTRACED) diagnostics.push(diagnostic); } };
  const harness = maximumItems === undefined ? await createOpenCodeAttachHarness(scenario, { options })
    : await createIngressHarness(scenario, { limits: { maximumItems }, options });
  try {
    const session = await harness.createSession();
    const output = session.startTurn(openCodeTurn('Work')).outputs[Symbol.asyncIterator]();
    try {
      const first = await output.next();
      assert.equal(first.value?.kind === 'event' && first.value.event.type, 'turn.started');
      await exercise({ wire, output, diagnostics });
    } finally {
      await output.return?.();
    }
  } finally {
    await harness.dispose();
  }
}

export async function observeFailedTurn(output: AsyncIterator<AgentProviderOutput>) {
  const events: AgentEvent[] = [];
  await assert.rejects(async () => {
    for (let next = await output.next(); !next.done; next = await output.next()) {
      if (next.value.kind === 'event') events.push(next.value.event);
    }
  }, { name: 'ProviderTurnUncertaintyError' });
  return {
    text: ofType(events, 'content.delta').map((event) => event.payload.delta).join(''),
    items: ofType(events, 'item.completed').map((event) => event.payload.status),
    outcomes: ofType(events, 'turn.completed').map((event) => event.payload.outcome),
  };
}

export async function assertFailureDiagnostics(diagnostics: readonly OpenCodeDiagnostic[], kind: SseFailure,
  fragment: boolean): Promise<void> {
  await until(() => diagnostics.length > 0, 'the stream failure diagnostic');
  const failure = kind === 'silence' ? 'opencode_transport_timeout'
    : kind === 'end of stream' ? 'opencode_transport_unavailable' : 'opencode_event_stream_failed';
  assert.deepEqual(diagnostics.map(({ reasonCode }) => reasonCode), fragment ? ['opencode_event_fragment_discarded', failure] : [failure]);
  assert.deepEqual(diagnostics.filter(({ reasonCode }) => reasonCode === 'opencode_event_fragment_discarded'), fragment
    ? [{ reasonCode: 'opencode_event_fragment_discarded', exitCode: null, signal: null, stderrBytes: 0 }] : []);
}
