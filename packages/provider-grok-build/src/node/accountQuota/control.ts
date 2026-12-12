// ------------------------------------------------------------------------------------------------
//                control.ts - Grok subscription usage read from the documented billing endpoint
// ------------------------------------------------------------------------------------------------

import type { AccountQuotaNativeRead } from '@agen-ai/provider-kit/node';
import { GROK_BUILD_ACCOUNT_QUOTA_NATIVE_MAX_BYTES } from './native.js';

export const GROK_BUILD_BILLING_URL = 'https://cli-chat-proxy.grok.com/v1/billing?format=credits';
const GROK_BUILD_BILLING_DEADLINE_MS = 10_000;

export interface GrokBuildAccountQuotaControlOptions {
  readonly accountQuotaToken: (signal: AbortSignal) => Promise<string | null>;
  readonly fetch?: typeof fetch;
}

async function boundedJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('grok_build_billing_response_empty');
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > GROK_BUILD_ACCOUNT_QUOTA_NATIVE_MAX_BYTES) {
      await reader.cancel();
      throw new Error('grok_build_billing_response_oversized');
    }
    chunks.push(value);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

/** Reads only with a token explicitly supplied by the application. */
export async function readGrokBuildAccountQuota(
  options: GrokBuildAccountQuotaControlOptions,
  callerSignal: AbortSignal,
): Promise<AccountQuotaNativeRead> {
  const signal = AbortSignal.any([callerSignal, AbortSignal.timeout(GROK_BUILD_BILLING_DEADLINE_MS)]);
  signal.throwIfAborted();
  const token = await options.accountQuotaToken(signal);
  signal.throwIfAborted();
  if (!token) return { kind: 'status', state: 'authentication_required' };
  const response = await (options.fetch ?? fetch)(GROK_BUILD_BILLING_URL, {
    method: 'GET',
    headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
    redirect: 'error',
    signal,
  });
  if (response.status === 401) {
    await response.body?.cancel();
    return { kind: 'status', state: 'authentication_required' };
  }
  if (!response.ok) {
    await response.body?.cancel();
    return { kind: 'status', state: 'temporarily_unavailable' };
  }
  return { kind: 'value', value: await boundedJson(response) };
}
