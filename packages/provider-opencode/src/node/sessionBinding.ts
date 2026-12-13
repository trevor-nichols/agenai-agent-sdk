// ------------------------------------------------------------------------------------------------
//                sessionBinding.ts - The OpenCode session an opening binds: resumed, created or forked, then checked - Dependencies: cleanup, fork, sessionTree
// ------------------------------------------------------------------------------------------------

import type { OpenCodeWriteOwner } from './joinedCalls.js';
import type { ProviderSessionIdentity } from '@agen-ai/provider-kit';

import { OpenCodeUnboundSessionError } from './cleanup.js';
import { openCodeApplicationValue, observeOpenCodeApplication } from './applicationCallbacks.js';
import { openCodeCallerWait } from './joinedCalls.js';
import { nativeId, nativeRecord } from './events/types.js';
import { openCodeForkRequest, type OpenCodeForkSource } from './fork.js';
import type { OpenCodeSessionMarker } from './materializationRuntime.js';
import type { OpenCodeServer } from './nativeServer.js';
import type { OpenCodeSessionRecord } from './sessionTree.js';
import { OpenCodeTransportError } from './transport/client.js';

export class OpenCodeSessionRuntimeError extends Error {
  constructor(readonly reasonCode: string, options?: ErrorOptions) {
    super('OpenCode session runtime failed.', options);
    this.name = 'OpenCodeSessionRuntimeError';
  }
}

/** OpenCode refused the call outright (a 4xx other than a timeout), so it applied nothing. */
function refusedOutright(error: unknown): boolean {
  const status = error instanceof OpenCodeTransportError ? error.diagnostics.status : undefined;
  return status !== undefined && status >= 400 && status < 500 && status !== 408;
}

/**
 * A new session or a fork, as OpenCode answers it (`Session.Info`). An attached server keeps a session whose creation it
 * did not answer definitely; the opening then says so (D47).
 */
async function createOpenCodeSession(server: OpenCodeServer, request: Readonly<{ operation: string; path: string; body: Readonly<Record<string, unknown>> }>,
  owner: OpenCodeWriteOwner, signal?: AbortSignal): Promise<Readonly<{ id: string; session: OpenCodeSessionRecord }>> {
  const created = await server.client.request({ operation: request.operation, method: 'POST', path: request.path, body: request.body, owner,
    ...(signal ? { signal } : {}) }).catch((error: unknown) => {
    throw server.owned || refusedOutright(error) ? error : new OpenCodeUnboundSessionError({ cause: error });
  });
  const session = nativeRecord(nativeRecord(created)?.data);
  const id = nativeId(session?.id);
  if (id && session) return { id, session };
  const invalid = new OpenCodeSessionRuntimeError('opencode_session_create_invalid');
  throw server.owned ? invalid : new OpenCodeUnboundSessionError({ cause: invalid });
}

/** A session resumed by its id, which writes nothing, or one created now for the opening that owns its writes. */
export type OpenCodeSessionTarget = Readonly<{ nativeSessionId: string } | {
  nativeSessionId: null;
  owner: OpenCodeWriteOwner;
  /** OpenCode's fork of this session through this turn, instead of a new session. */
  fork?: OpenCodeForkSource;
  onSessionCreated?: (nativeSessionId: string) => void;
}>;

/**
 * The OpenCode session an opening binds: the one it resumes, as read with the opening's other reads, or a new one or
 * OpenCode's fork of this one, created now with the application's marker. OpenCode's record must be the session asked
 * for, and the marker must accept its metadata.
 */
export async function bindOpenCodeSession(input: OpenCodeSessionTarget & Readonly<{
  server: OpenCodeServer;
  identity: ProviderSessionIdentity;
  marker?: OpenCodeSessionMarker;
  resumed?: OpenCodeSessionRecord;
  signal?: AbortSignal;
}>): Promise<Readonly<{ nativeSessionId: string; session: OpenCodeSessionRecord | undefined }>> {
  const { server, signal } = input;
  let nativeSessionId: string;
  let session = input.resumed;
  if (input.nativeSessionId !== null) nativeSessionId = input.nativeSessionId;
  else {
    const { owner } = input;
    const marker = input.marker;
    const metadata = marker && openCodeApplicationValue(() => marker.write(input.identity), (cause) => {
      throw new OpenCodeSessionRuntimeError('opencode_session_marker_refused', { cause });
    });
    if (marker && metadata === undefined) throw new OpenCodeSessionRuntimeError('opencode_session_marker_refused');
    const created = await createOpenCodeSession(server, input.fork ? await openCodeForkRequest(server.client, input.fork, signal)
      : { operation: 'session.create', path: '/api/session', body: { location: { directory: server.workspace }, ...(metadata ? { metadata } : {}) } },
    owner, signal);
    nativeSessionId = created.id;
    session = created.session;
    input.onSessionCreated?.(nativeSessionId);
    // A fork copies history, not metadata: the application's marker is written to the new session, and checked as OpenCode
    // then holds it, read back when its update answers no record, never as sent.
    if (input.fork && metadata) {
      const path = `/api/session/${encodeURIComponent(nativeSessionId)}`;
      const updated = nativeRecord(nativeRecord(await server.client.request({ operation: 'session.update', method: 'PATCH', path, body: { metadata }, owner,
        ...(signal ? { signal } : {}) }))?.data);
      session = nativeId(updated?.id) === nativeSessionId ? updated
        : nativeRecord(nativeRecord(await server.client.request({ operation: 'session.get', method: 'GET', path, ...(signal ? { signal } : {}) }))?.data);
    }
  }
  if (nativeId(session?.id) !== nativeSessionId) throw new OpenCodeSessionRuntimeError('opencode_session_binding_mismatch');
  if (input.marker) {
    const marker = input.marker;
    let refusal: OpenCodeSessionRuntimeError | undefined;
    const check = observeOpenCodeApplication(() => marker.check(session?.metadata, input.identity), undefined, (cause) => {
      refusal = new OpenCodeSessionRuntimeError('opencode_session_marker_refused', { cause });
    });
    await openCodeCallerWait(Promise.resolve(check), signal);
    if (refusal) throw refusal;
  }
  return { nativeSessionId, session };
}
