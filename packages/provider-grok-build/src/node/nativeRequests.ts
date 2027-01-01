// ------------------------------------------------------------------------------------------------
//                nativeRequests.ts - Grok's reverse requests and their native cancel answers
// ------------------------------------------------------------------------------------------------

import {
  AcpRpcHandlerError,
  type AcpJsonValue,
  type AcpRequestId,
  type AcpReverseRequestHandler,
} from '@agen-ai/acp-transport';

// ------------------------------------------------------------------------------------------------
//                Contracts
// ------------------------------------------------------------------------------------------------

/** `session/request_permission`, `_x.ai/ask_user_question` and `_x.ai/exit_plan_mode`. */
export type GrokBuildNativeRequestKind = 'permission' | 'question' | 'plan' | 'trust';

export const GROK_BUILD_NATIVE_REQUEST_METHODS = Object.freeze({
  permission: 'session/request_permission',
  question: '_x.ai/ask_user_question',
  plan: '_x.ai/exit_plan_mode',
  trust: '_x.ai/folder_trust/request',
} as const satisfies Record<GrokBuildNativeRequestKind, string>);

export interface GrokBuildNativeRequest {
  readonly kind: GrokBuildNativeRequestKind;
  /** Grok's JSON-RPC id; a restarted Grok numbers its requests again, so it identifies only the reply. */
  readonly requestId: AcpRequestId;
  /** Arrival order on this Grok process. */
  readonly occurrence: number;
  /** Grok's params until the request settles; empty afterwards, so a settled request keeps no payload. */
  readonly params: Readonly<Record<string, unknown>>;
  /** The Grok session that asked: the main session or one of its subagents. */
  readonly requestingSessionId: string;
  /** The tool call Grok's `pending_interaction` and `interaction_resolved` updates name. */
  readonly toolCallId?: string;
  /** Grok's params as JSON bytes, counted by every buffer that holds the request. */
  readonly retainedBytes: number;
  /** Aborted when Grok withdraws or resolves the request itself, or the connection closes. */
  readonly signal: AbortSignal;
  /** Answers with Grok's own cancel for this kind; false when already answered. */
  readonly cancel: () => boolean;
  /** Grok resolved the interaction itself: answers with its cancel and aborts `signal`. */
  readonly withdraw: () => boolean;
  /** True only when ACP completed the exact reply write while this request was still pending. */
  readonly delivery: Promise<boolean>;
  /** A queued answer was suppressed before entering stdin. Its native cancellation is separate. */
  readonly refused?: () => boolean;
  readonly enterAnswer: (result: AcpJsonValue | null, signal?: AbortSignal) => boolean;
  readonly settled: () => boolean;
  /** ACP has settled the reverse response write or abandoned it on teardown. */
  readonly written: Promise<void>;
}

export type GrokBuildNativeRequestSink = (request: GrokBuildNativeRequest) => void;

// ------------------------------------------------------------------------------------------------
//                Native Answers
// ------------------------------------------------------------------------------------------------

const RELEASED_PARAMS: Readonly<Record<string, unknown>> = Object.freeze({});

function record(value: unknown): Readonly<Record<string, unknown>> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Readonly<Record<string, unknown>>
    : {};
}

/** The JSON size of a Grok message as the provider holds it; at least one byte. */
export function grokBuildRetainedBytes(value: unknown): number {
  return Math.max(1, Buffer.byteLength(JSON.stringify(value ?? null) ?? 'null', 'utf8'));
}

/** Grok's own cancel: ACP `cancelled` for permissions and questions; plan approval has no cancel outcome. */
function nativeCancel(kind: GrokBuildNativeRequestKind): AcpJsonValue | AcpRpcHandlerError {
  switch (kind) {
    case 'permission': return { outcome: { outcome: 'cancelled' } };
    case 'question': return { outcome: 'cancelled' };
    case 'trust':
    case 'plan': return new AcpRpcHandlerError(-32_800, 'Request cancelled');
  }
}

/** Identify one-shot declines from native semantics. A remembered rejection also changes settings. */
function decline(kind: GrokBuildNativeRequestKind, params: Readonly<Record<string, unknown>>, result: AcpJsonValue) {
  const { outcome } = record(result);
  if (kind === 'trust') return outcome === 'reject';
  if (kind === 'plan') return outcome === 'abandoned' || outcome === 'request_changes';
  if (kind !== 'permission' || !Array.isArray(params.options)) return false;
  const selected = record(outcome);
  const options = params.options.map(record).filter(option => option.optionId === selected.optionId);
  return selected.outcome === 'selected' && typeof selected.optionId === 'string'
    && options.length === 1 && options[0]?.kind === 'reject_once';
}

function requestingSession(kind: GrokBuildNativeRequestKind, params: Readonly<Record<string, unknown>>): string {
  const toolMeta = record(record(params.toolCall)._meta);
  const requesting = kind === 'permission' ? toolMeta['x.ai/requestingSessionId'] : undefined;
  if (typeof requesting === 'string' && requesting.length > 0 && requesting.length <= 160) return requesting;
  return typeof params.sessionId === 'string' ? params.sessionId : '';
}

/** One reverse-request handler per kind; the sink owns routing, and the promise is Grok's answer. */
export function createGrokBuildNativeRequestHandler(
  kind: GrokBuildNativeRequestKind,
  sink: GrokBuildNativeRequestSink,
  nextOccurrence: () => number,
  authorize?: () => boolean,
): AcpReverseRequestHandler {
  return ({ id, params, signal, settled: written, onResponseWritten, onBeforeResponseWrite }) => new Promise<AcpJsonValue>((resolve, reject) => {
    let values = record(params);
    const withdrawal = new AbortController();
    const requestSignal = AbortSignal.any([signal, withdrawal.signal]);
    let answered = false;
    let refused = false;
    let retired = false;
    const delivery = Promise.withResolvers<boolean>();
    onResponseWritten?.(() => delivery.resolve(true));
    void written.then(() => delivery.resolve(false));
    const settle = (result: AcpJsonValue | AcpRpcHandlerError): boolean => {
      if (answered) return false;
      answered = true;
      values = RELEASED_PARAMS;
      if (result instanceof AcpRpcHandlerError) reject(result);
      else resolve(result);
      return true;
    };
    requestSignal.addEventListener('abort', () => {
      delivery.resolve(false);
      settle(nativeCancel(kind));
    }, { once: true });
    const refuse = () => {
      refused = true;
      withdrawal.abort();
      return false;
    };
    const nativeToolCallId = kind === 'permission' ? record(values.toolCall).toolCallId : values.toolCallId;
    const toolCallId = typeof nativeToolCallId === 'string' ? nativeToolCallId : undefined;
    const request: GrokBuildNativeRequest = Object.freeze({
      kind,
      requestId: id,
      occurrence: nextOccurrence(),
      get params() { return values; },
      requestingSessionId: requestingSession(kind, values),
      ...(toolCallId === undefined ? {} : { toolCallId }),
      retainedBytes: grokBuildRetainedBytes(params),
      signal: requestSignal,
      cancel: () => {
        retired = true;
        delivery.resolve(false);
        return settle(nativeCancel(kind));
      },
      enterAnswer(result: AcpJsonValue | null, answerSignal?: AbortSignal) {
        if (answered) return false;
        if (authorize && result !== null && !decline(kind, values, result)) {
          if (!onBeforeResponseWrite) return refuse();
          const current = () => !retired && !requestSignal.aborted && !answerSignal?.aborted;
          const check = () => {
            try {
              if (current() && authorize() && current()) return true;
            } catch { /* Never answer on an unavailable authority. */ }
            return refuse();
          };
          if (!check() || answered) return false;
          onBeforeResponseWrite(check);
        }
        return settle(result === null ? nativeCancel(kind) : result);
      },
      refused: () => refused,
      delivery: delivery.promise,
      withdraw() {
        retired = true;
        if (answered) { delivery.resolve(false); return false; }
        withdrawal.abort();
        return true;
      },
      settled: () => answered,
      written,
    });
    if (requestSignal.aborted) {
      request.cancel();
      return;
    }
    try {
      sink(request);
    } catch {
      request.cancel();
    }
  });
}
