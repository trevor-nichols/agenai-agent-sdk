// ------------------------------------------------------------------------------------------------
//                nativeInteractions.ts - Grok's own resolution of its prompts, per session tool call and subagent
// ------------------------------------------------------------------------------------------------

import { createHash } from 'node:crypto';

import { GROK_BUILD_NATIVE_REQUEST_METHODS, type GrokBuildNativeRequest } from './nativeRequests.js';

/**
 * Grok announces each prompt with `pending_interaction` and reports `interaction_resolved` on the asking
 * session once it no longer waits for it, also when it resolved the prompt itself. A finished subagent
 * attempt asks nothing more. A request Grok resolved is stale: it never opens, and one already waiting
 * or open is withdrawn with Grok's own cancel.
 */
export interface GrokBuildNativeInteractions {
  /** Updates from any session of the tree, before routing. */
  readonly observe: (sessionId: unknown, update: Readonly<Record<string, unknown>>) => void;
  /** False for a request Grok already resolved or whose subagent attempt finished. */
  readonly admit: (request: GrokBuildNativeRequest) => boolean;
}

/** Per collection (announcements, resolutions, finished attempts); older entries are forgotten first. */
const REMEMBERED_LIMIT = 1_024;

/** Stands for every announced kind no native request has, so a remembered entry stays small. */
const OTHER_KIND = 'other';

function identity(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 && value.length <= 512 ? value : undefined;
}

/** Native ids may hold any character, NUL included, so a key is the digest of their JSON tuple. */
function interactionKey(...parts: readonly string[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('base64url');
}

export function grokBuildInteractionToolKey(sessionId: string, toolCallId: string): string {
  return interactionKey('tool', sessionId, toolCallId);
}

function announcedKind(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  return Object.hasOwn(GROK_BUILD_NATIVE_REQUEST_METHODS, value) ? value : OTHER_KIND;
}

export function createGrokBuildNativeInteractions(): GrokBuildNativeInteractions {
  const resolved = new Map<string, string | undefined>();
  const announcements = new Map<string, string | undefined>();
  const finished = new Set<string>();
  const live = new Map<string, Set<GrokBuildNativeRequest>>();
  const sessionKey = (sessionId: string) => interactionKey('session', sessionId);
  const remember = (set: Set<string>, value: string) => {
    set.delete(value);
    set.add(value);
    if (set.size > REMEMBERED_LIMIT) set.delete(set.values().next().value!);
  };
  const recordKind = (target: Map<string, string | undefined>, key: string, kind: string | undefined) => {
    target.delete(key);
    target.set(key, kind);
    if (target.size > REMEMBERED_LIMIT) target.delete(target.keys().next().value!);
  };
  const withdraw = (key: string) => {
    for (const request of live.get(key) ?? []) request.withdraw();
    live.delete(key);
  };
  const track = (key: string, request: GrokBuildNativeRequest) => {
    const requests = live.get(key) ?? new Set<GrokBuildNativeRequest>();
    requests.add(request);
    live.set(key, requests);
    void request.written.then(() => {
      requests.delete(request);
      if (requests.size === 0 && live.get(key) === requests) live.delete(key);
    });
  };

  return Object.freeze<GrokBuildNativeInteractions>({
    observe(sessionId, update) {
      if (typeof sessionId !== 'string') return;
      const toolCallId = typeof update.tool_call_id === 'string' ? update.tool_call_id : undefined;
      const child = identity(update.child_session_id) ?? identity(update.subagent_id);
      switch (update.sessionUpdate) {
        case 'pending_interaction':
          if (toolCallId !== undefined) {
            const key = grokBuildInteractionToolKey(sessionId, toolCallId);
            withdraw(key);
            resolved.delete(key);
            recordKind(announcements, key, announcedKind(update.kind));
          }
          return;
        case 'interaction_resolved':
          if (toolCallId === undefined) return;
          {
            const key = grokBuildInteractionToolKey(sessionId, toolCallId);
            recordKind(resolved, key, announcements.get(key));
            announcements.delete(key);
            withdraw(key);
          }
          return;
        case 'subagent_spawned':
        case 'subagent_progress':
          if (child) finished.delete(sessionKey(child));
          return;
        case 'subagent_finished':
          if (!child) return;
          // A subagent Grok will wake again may ask in its next attempt.
          if (update.will_wake !== true) remember(finished, sessionKey(child));
          withdraw(sessionKey(child));
          return;
        default:
      }
    },
    admit(request) {
      const sessionId = request.requestingSessionId;
      const key = request.toolCallId === undefined ? undefined : grokBuildInteractionToolKey(sessionId, request.toolCallId);
      if (finished.has(sessionKey(sessionId))) return false;
      if (key !== undefined && resolved.has(key)) {
        const kind = resolved.get(key);
        // A tool can finish its permission question and then ask an elicitation under the same native id.
        if (kind === undefined || kind === request.kind) return false;
      }
      if (key !== undefined) track(key, request);
      track(sessionKey(sessionId), request);
      return true;
    },
  });
}
