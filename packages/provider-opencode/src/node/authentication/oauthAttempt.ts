// ------------------------------------------------------------------------------------------------
//                oauthAttempt.ts - One OpenCode OAuth attempt over its integration API (MS009-D12)
// ------------------------------------------------------------------------------------------------

import type { AgentAuthenticationInteraction } from '@agen-ai/agent-runtime';

import { nativeId, nativeRecord } from '../events/types.js';
import type { OpenCodeWriteCallers } from '../joinedCalls.js';
import { OPENCODE_OAUTH_MODE, OPENCODE_OAUTH_STATUS } from '../tolerance.js';
import { OpenCodeTransportError, type OpenCodeHttpClient } from '../transport/client.js';
import type { OpenCodeLoginMethod } from './connections.js';

/**
 * What `POST /api/integration/{id}/connect/oauth` returns (`Integration.Attempt`), reduced to what the user sees.
 * An attempt that needs a pasted code (`mode: code`) or reports no usable HTTPS URL is `unusable` here.
 */
export type OpenCodeOAuthStart =
  | Readonly<{ kind: 'awaiting_user'; attemptId: string; verificationUrl: string; userCode?: string;
    interaction: AgentAuthenticationInteraction; expiresAt?: string }>
  | Readonly<{ kind: 'unusable'; attemptId: string }>;

/** `Integration.AttemptStatus`: `pending`, `complete`, `failed` or `expired`; a vanished attempt is `lost`. */
export type OpenCodeOAuthStatus = 'pending' | 'complete' | 'failed' | 'expired' | 'lost' | 'unknown';

export class OpenCodeLoginError extends Error {
  constructor(readonly reasonCode: string) {
    super('The OpenCode login could not continue.');
    this.name = 'OpenCodeLoginError';
  }
}

const USER_CODE = /^[A-Za-z0-9][A-Za-z0-9-]{3,63}$/u;
const INSTRUCTION_CODE = /\bcode:\s*([A-Za-z0-9][A-Za-z0-9-]{3,63})\b/u;

function attemptPath(method: OpenCodeLoginMethod, attemptId?: string): string {
  const base = `/api/integration/${encodeURIComponent(method.integrationId)}/connect/oauth`;
  return attemptId === undefined ? base : `${base}/${encodeURIComponent(attemptId)}`;
}

function httpsUrl(value: unknown): URL | undefined {
  if (typeof value !== 'string' || value.length > 2_048) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password ? url : undefined;
  } catch {
    return undefined;
  }
}

/** A device authorization carries its code in the URL (`user_code`) or in OpenCode's instructions. */
function userCodeOf(url: URL, instructions: unknown): string | undefined {
  const fromUrl = url.searchParams.get('user_code') ?? undefined;
  if (fromUrl !== undefined && USER_CODE.test(fromUrl)) return fromUrl;
  const match = typeof instructions === 'string' ? INSTRUCTION_CODE.exec(instructions)?.[1] : undefined;
  return match;
}

/**
 * Begins OpenCode's own OAuth attempt; one that needs a pasted code (`mode: code`) is not completable here
 * (`OPENCODE_OAUTH_MODE`). The auth store retains the attempt across instances, and the sending instance separately owes
 * its POST until OpenCode answers or the attempt settles.
 */
export async function startOpenCodeOAuth(client: Pick<OpenCodeHttpClient, 'request'>, method: OpenCodeLoginMethod,
  owner: OpenCodeWriteCallers, decided: Promise<unknown> | undefined, signal?: AbortSignal): Promise<OpenCodeOAuthStart> {
  signal?.throwIfAborted();
  const response = nativeRecord(nativeRecord(await client.request({ operation: 'integration.connect.oauth', method: 'POST',
    path: attemptPath(method), body: { methodID: method.oauthMethodId }, located: true,
    owner, ...(decided ? { decided } : {}) }))?.data);
  const attemptId = nativeId(response?.attemptID);
  if (!response || !attemptId) throw new OpenCodeLoginError('opencode_login_response_unrecognized');
  const url = httpsUrl(response.url);
  const expires = Number(nativeRecord(response.time)?.expires);
  const expiresAt = Number.isSafeInteger(expires) && expires > 0 ? new Date(expires).toISOString() : undefined;
  const unusable = Object.freeze({ kind: 'unusable' as const, attemptId });
  if (OPENCODE_OAUTH_MODE.read(response.mode) !== 'auto' || !url) return unusable;
  const base = { kind: 'awaiting_user' as const, attemptId, verificationUrl: url.href, ...(expiresAt ? { expiresAt } : {}) };
  if (method.flow === 'browser') return Object.freeze({ ...base, interaction: Object.freeze({ kind: 'browser' as const, url: url.href }) });
  const userCode = userCodeOf(url, response.instructions);
  if (!userCode) return unusable;
  return Object.freeze({ ...base, userCode, interaction: Object.freeze({ kind: 'device_code' as const, verificationUrl: url.href, userCode }) });
}

/** OpenCode's attempt status, read through `OPENCODE_OAUTH_STATUS`; an answer that carries none throws, as one it cannot read. */
export async function readOpenCodeOAuthStatus(client: Pick<OpenCodeHttpClient, 'request'>, method: OpenCodeLoginMethod,
  attemptId: string, signal?: AbortSignal): Promise<OpenCodeOAuthStatus> {
  let status: unknown;
  try {
    status = nativeRecord(nativeRecord(await client.request({ operation: 'integration.oauth.status', method: 'GET',
      path: attemptPath(method, attemptId), located: true, ...(signal ? { signal } : {}) }))?.data)?.status;
  } catch (error) {
    if (error instanceof OpenCodeTransportError && error.category === 'not_found') return 'lost';
    throw error;
  }
  if (typeof status !== 'string') throw new OpenCodeTransportError('protocol_error', 'integration.oauth.status');
  return OPENCODE_OAUTH_STATUS.read(status);
}

/**
 * OpenCode's cancel. OpenCode 2.2.5 answers 204 for any attempt id and removes only a pending attempt it is not already
 * saving, so the answer confirms nothing; the status read after it does.
 */
export async function cancelOpenCodeOAuth(client: Pick<OpenCodeHttpClient, 'request'>, method: OpenCodeLoginMethod,
  attemptId: string, decided: Promise<void>, owner: OpenCodeWriteCallers): Promise<void> {
  try {
    await client.request({ operation: 'integration.oauth.cancel', method: 'DELETE', path: attemptPath(method, attemptId), located: true,
      decided, owner });
  } catch (error) {
    if (!(error instanceof OpenCodeTransportError && error.category === 'not_found')) throw error;
  }
}
