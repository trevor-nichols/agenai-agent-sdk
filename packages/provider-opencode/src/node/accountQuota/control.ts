// ------------------------------------------------------------------------------------------------
//                control.ts - OpenCode Go usage read with the key OpenCode itself receives (MS009-D8)
// ------------------------------------------------------------------------------------------------

import { awaitSignal, createAbortScope } from '@agen-ai/provider-kit';
import type { AccountQuotaNativeRead } from '@agen-ai/provider-kit/node';

import { OPENCODE_ACCOUNT_QUOTA_NATIVE_MAX_BYTES } from './native.js';

export const OPENCODE_GO_USAGE_URL = 'https://opencode.ai/zen/go/v1/usage' as const;
export const OPENCODE_GO_USAGE_USER_AGENT = 'agen-ai-provider-opencode/opencode-go-usage' as const;

export interface OpenCodeGoUsageRequest {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly signal: AbortSignal;
}

export interface OpenCodeGoUsageResponse {
  readonly status: number;
  readonly contentType: string | undefined;
  readonly body: AsyncIterable<Uint8Array>;
  readonly close: () => void;
}

export type OpenCodeGoUsageUpstream = (request: OpenCodeGoUsageRequest) => Promise<OpenCodeGoUsageResponse>;

export interface OpenCodeAccountQuotaControlOptions {
  /** `OPENCODE_API_KEY` as OpenCode receives it; the instance's credentials are fixed for its lifetime. */
  readonly key: string;
  readonly upstream?: OpenCodeGoUsageUpstream;
}

/** The Go usage route over `fetch` (the application's, when it gives one). */
export const createOpenCodeGoUsageUpstream = (fetchFn: typeof fetch = fetch): OpenCodeGoUsageUpstream => async (request) => {
  const response = await fetchFn(request.url, { headers: request.headers, signal: request.signal, redirect: 'error' });
  const body = response.body;
  return {
    status: response.status,
    contentType: response.headers.get('content-type') ?? undefined,
    body: body ? (body as unknown as AsyncIterable<Uint8Array>) : (async function* () { /* no body */ })(),
    close() { void body?.cancel().catch(() => undefined); },
  };
};

/** Reading usage is not harness traffic: one bearer GET of OpenCode's Go usage route, bounded and closed. */
export async function readOpenCodeAccountQuota(
  options: OpenCodeAccountQuotaControlOptions,
  callerSignal: AbortSignal,
): Promise<AccountQuotaNativeRead> {
  const scope = createAbortScope({ callerSignal, deadline: new Date(Date.now() + 10_000) });
  let response: OpenCodeGoUsageResponse | undefined;
  try {
    scope.signal.throwIfAborted();
    response = await awaitSignal({
      operation: (options.upstream ?? createOpenCodeGoUsageUpstream())({
        url: OPENCODE_GO_USAGE_URL,
        headers: { accept: 'application/json', authorization: `Bearer ${options.key}`, 'user-agent': OPENCODE_GO_USAGE_USER_AGENT },
        signal: scope.signal,
      }),
      signal: scope.signal,
      onLateResolution: (late) => late.close(),
    });
    scope.signal.throwIfAborted();
    if (response.status === 401) return { kind: 'status', state: 'authentication_required' };
    // The Go usage route answers 403 when the key's workspace has no Go entitlement.
    if (response.status === 403) return { kind: 'status', state: 'inapplicable' };
    if (response.status !== 200) return { kind: 'status', state: 'temporarily_unavailable' };
    if (!/^application\/json(?:;|$)/iu.test(response.contentType ?? '')) throw new Error('OpenCode Go usage response content type is invalid.');
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    const iterator = response.body[Symbol.asyncIterator]();
    for (;;) {
      const next = await awaitSignal({ operation: Promise.resolve(iterator.next()), signal: scope.signal });
      if (next.done) break;
      bytes += next.value.byteLength;
      if (bytes > OPENCODE_ACCOUNT_QUOTA_NATIVE_MAX_BYTES) throw new Error('OpenCode Go usage response exceeds its byte limit.');
      chunks.push(next.value);
    }
    let value: unknown;
    try { value = JSON.parse(Buffer.concat(chunks, bytes).toString('utf8')); }
    catch { throw new Error('OpenCode Go usage response is invalid JSON.'); }
    scope.signal.throwIfAborted();
    return { kind: 'value', value };
  } finally {
    try { response?.close(); } finally { scope.dispose(); }
  }
}
