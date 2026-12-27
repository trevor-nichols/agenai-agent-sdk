// ------------------------------------------------------------------------------------------------
//                permissionProfileList.ts - Codex's named permission profiles from permissionProfile/list - Dependencies: client
// ------------------------------------------------------------------------------------------------

import { AGENT_CONFIGURATION_OPTIONS_MAX_LENGTH } from '@agen-ai/agent-protocol';

import { CodexAppServerRequestError, type CodexAppServerClient } from './client.js';
import { codexMethodUnoffered } from './client/unoffered.js';
import { codexRecord, codexString, type CodexJsonValue } from './protocol.js';

/** Codex's profile entries in its order; `unoffered` when the running Codex has no such method; `refused` for any other refusal. */
export type CodexPermissionProfileList = readonly CodexJsonValue[] | 'unoffered' | 'refused';

const PAGE_SIZE = AGENT_CONFIGURATION_OPTIONS_MAX_LENGTH;
const MAX_PAGES = 100;

const allowedCount = (entries: readonly CodexJsonValue[]) => entries.filter((entry) => codexRecord(entry).allowed === true).length;

/**
 * Follows Codex's cursor until it ends, repeats, or enough allowed profiles fill the field. A refusal of
 * any page lists nothing; only a definitive method-not-found means the running Codex has no profiles.
 */
export async function readCodexPermissionProfiles(
  client: Pick<CodexAppServerClient, 'listPermissionProfiles'>,
  cwd: string,
  signal?: AbortSignal,
  complete = false,
): Promise<CodexPermissionProfileList> {
  const entries: CodexJsonValue[] = [];
  const cursors = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    let answer: CodexJsonValue;
    try {
      answer = await client.listPermissionProfiles({ cwd, limit: PAGE_SIZE, ...(cursor === undefined ? {} : { cursor }), ...(signal ? { signal } : {}) });
    } catch (error) {
      if (!(error instanceof CodexAppServerRequestError)) throw error;
      if (complete && page > 0) return 'refused';
      return codexMethodUnoffered(error, 'permissionProfile/list') ? 'unoffered' : 'refused';
    }
    const { data, nextCursor } = codexRecord(answer);
    if (complete) {
      if (!Array.isArray(data) || data.length > PAGE_SIZE || entries.length + data.length > 1_000) return 'refused';
      entries.push(...data);
      if (nextCursor === null) return Object.freeze(entries);
      if (typeof nextCursor !== 'string' || !nextCursor || nextCursor.length > 4_096 || !nextCursor.isWellFormed()
        || nextCursor.trim() !== nextCursor || /\p{Cc}/u.test(nextCursor) || cursors.has(nextCursor)) return 'refused';
      cursors.add(nextCursor);
      cursor = nextCursor;
      continue;
    }
    if (Array.isArray(data)) entries.push(...data);
    cursor = codexString(nextCursor);
    if (cursor === undefined || cursors.has(cursor) || allowedCount(entries) >= AGENT_CONFIGURATION_OPTIONS_MAX_LENGTH) break;
    cursors.add(cursor);
  }
  return complete ? 'refused' : Object.freeze(entries);
}
