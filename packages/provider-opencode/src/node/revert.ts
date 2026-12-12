// ------------------------------------------------------------------------------------------------
//                revert.ts - OpenCode's own staged revert, as session operations (D29)
// ------------------------------------------------------------------------------------------------

import type { AgentOperationInvocation, AgentOperationResult } from '@agen-ai/agent-protocol';

import { OPENCODE_ROUTES, openCodeOffers } from './advertisement.js';
import { nativeId, nativeRecord } from './events/types.js';
import { OPENCODE_REVERT_OPERATION_IDS } from './interactionCatalog.js';
import type { OpenCodeWriteOwner } from './joinedCalls.js';
import type { OpenCodeMaterialization } from './materializationRuntime.js';
import { OpenCodeTransportError, type OpenCodeHttpClient } from './transport/client.js';

const PAGE_LIMIT = 200;
const MAX_PAGES = 500;

function result(invocation: AgentOperationInvocation, outputText: string): AgentOperationResult {
  return Object.freeze({ invocationId: invocation.invocationId, status: 'completed', outputText });
}

function failed(invocation: AgentOperationInvocation, code: string, message: string): AgentOperationResult {
  return Object.freeze({ invocationId: invocation.invocationId, status: 'failed',
    error: Object.freeze({ category: 'provider', code, message, recovery: Object.freeze({ kind: 'none' }) }) });
}

/** The session's prompts, oldest first, as OpenCode lists its user messages. */
async function prompts(client: Pick<OpenCodeHttpClient, 'request'>, session: string, signal?: AbortSignal): Promise<readonly string[]> {
  const ids: string[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const answer = nativeRecord(await client.request({ operation: 'session.message.list', method: 'GET', path: `${session}/message`,
      query: cursor ? { cursor, type: 'user' } : { order: 'asc', type: 'user', limit: String(PAGE_LIMIT) }, ...(signal ? { signal } : {}) }));
    for (const entry of Array.isArray(answer?.data) ? answer.data : []) {
      const message = nativeRecord(entry);
      const id = nativeId(message?.id);
      if (message?.type === 'user' && id) ids.push(id);
    }
    cursor = nativeId(nativeRecord(answer?.cursor)?.next);
    if (!cursor) break;
  }
  return ids;
}

/** OpenCode refused the call outright; its other failures leave the outcome unknown and are rethrown. */
const refused = (error: unknown) => error instanceof OpenCodeTransportError && error.diagnostics.status !== undefined
  && error.diagnostics.status >= 400 && error.diagnostics.status < 500 && error.diagnostics.status !== 408;

/**
 * OpenCode stages a revert at a prompt (`revert/stage`, restoring the files those turns changed where it kept snapshots),
 * drops the staged turns for good (`revert/commit`) or cancels the stage (`DELETE revert`). A new prompt commits a staged
 * revert, as `revert/commit` does; only `DELETE revert` before then keeps the turns. OpenCode answers a commit or a cancel
 * with nothing staged as a success that changed nothing, so the session's own `revert` decides whether either may run,
 * and its turns afterwards whether it did: another client may have kept or cancelled the stage in between.
 * Reverting again moves the boundary one turn earlier. Each is offered only while the installed OpenCode publishes it.
 */
export async function invokeOpenCodeRevert(input: {
  readonly invocation: AgentOperationInvocation;
  readonly nativeSessionId: string;
  /** The session's server, acquired through its owner, and the owner's gate for the revert's writes. */
  readonly acquire: () => Promise<OpenCodeMaterialization>;
  readonly gated: (client: OpenCodeHttpClient) => OpenCodeHttpClient;
  readonly onProviderExecutionStarted?: () => void;
  readonly warn?: (reasonCode: string) => void;
  readonly signal?: AbortSignal;
  readonly owner: OpenCodeWriteOwner;
}): Promise<AgentOperationResult> {
  const { invocation, owner, signal } = input;
  const client = input.gated((await input.acquire()).client);
  input.onProviderExecutionStarted?.();
  const session = `/api/session/${encodeURIComponent(input.nativeSessionId)}`;
  const operation = invocation.operationId;
  const route = operation === OPENCODE_REVERT_OPERATION_IDS.revert ? OPENCODE_ROUTES.revertStage
    : operation === OPENCODE_REVERT_OPERATION_IDS.keep ? OPENCODE_ROUTES.revertCommit : OPENCODE_ROUTES.revertClear;
  if (!await openCodeOffers(client, route, signal)) {
    return failed(invocation, 'opencode_operation_unavailable', 'The installed OpenCode does not offer this operation.');
  }
  try {
    const state = nativeRecord(nativeRecord(await client.request({ operation: 'session.get', method: 'GET', path: session, ...(signal ? { signal } : {}) }))?.data);
    const boundary = nativeId(nativeRecord(state?.revert)?.messageID);
    if (operation === OPENCODE_REVERT_OPERATION_IDS.revert) {
      const all = await prompts(client, session, signal);
      const end = boundary === undefined ? all.length : all.indexOf(boundary);
      const target = end > 0 ? all[end - 1] : undefined;
      if (!target) return failed(invocation, 'opencode_revert_nothing', 'OpenCode holds no earlier turn to revert.');
      const staged = nativeRecord(nativeRecord(await client.request({ operation: 'session.revert.stage', method: 'POST', path: `${session}/revert/stage`,
        body: { messageID: target, files: true }, owner, ...(signal ? { signal } : {}) }))?.data);
      const files = Array.isArray(staged?.files) ? staged.files.length : 0;
      return result(invocation, `OpenCode staged a revert from that turn on and restored ${files} changed file${files === 1 ? '' : 's'}. `
        + 'Undo the revert to keep those turns. Keeping it, or sending the next prompt, deletes them for good.');
    }
    if (boundary === undefined) return failed(invocation, 'opencode_revert_nothing_staged', 'OpenCode holds no staged revert; nothing changed.');
    const keep = operation === OPENCODE_REVERT_OPERATION_IDS.keep;
    await (keep
      ? client.request({ operation: 'session.revert.commit', method: 'POST', path: `${session}/revert/commit`, owner, ...(signal ? { signal } : {}) })
      : client.request({ operation: 'session.revert.clear', method: 'DELETE', path: `${session}/revert`, owner, ...(signal ? { signal } : {}) }));
    // OpenCode answered the write; only its history tells which way the stage went, and a failed read of it says nothing.
    const listed = await prompts(client, session, signal).then((ids) => ids.includes(boundary), () => undefined);
    if (listed === undefined) return Object.freeze({ invocationId: invocation.invocationId, status: 'accepted' });
    if (keep) {
      return listed ? failed(invocation, 'opencode_revert_cancelled_elsewhere', 'OpenCode kept the turns: the staged revert was cancelled before it was kept.')
        : result(invocation, 'OpenCode dropped the reverted turns.');
    }
    return listed ? result(invocation, 'OpenCode undid the staged revert.')
      : failed(invocation, 'opencode_revert_kept_elsewhere', 'OpenCode deleted the turns: the staged revert was kept before it was undone.');
  } catch (error) {
    if (refused(error)) return failed(invocation, 'opencode_revert_refused', 'OpenCode refused the revert; the session is unchanged.');
    throw error;
  }
}
