// ------------------------------------------------------------------------------------------------
//                sessionClaims.ts - Reject contradictory native identity and activity observations
// ------------------------------------------------------------------------------------------------

import { GROK_BUILD_SESSION_HEADER_KEYS, recordGrokBuildValue as record } from '../nativeShape.js';

export interface SessionScope {
  readonly cwd: string;
  readonly sessionId?: string;
  /** Omitted for identity-only checks, including cleanup ownership. */
  readonly activity?: 'idle' | { readonly promptId: string | undefined };
}

const empty = (value: unknown) => Array.isArray(value) && value.length === 0;

function emptyQueue(value: unknown) {
  if (Array.isArray(value)) return empty(value);
  const held = record(value);
  return held.state === 'reported' && Object.keys(held).length === 3 && empty(held.queued) && empty(held.received);
}

// Partial headers can disprove idleness. Only the full session/info reply can prove it.
function reportsActivity(claims: Readonly<Record<string, unknown>>): boolean {
  const context = record(claims.context);
  return (claims.heldPrompts != null && !emptyQueue(claims.heldPrompts))
    || (Object.hasOwn(claims, 'turnIndex') && claims.turnIndex !== 0)
    || (Object.hasOwn(context, 'toolCallCount') && context.toolCallCount !== 0);
}

// Inspect only identity-bearing headers. Commands and other opaque payloads can
// legitimately describe different directories or activity in another session.
export function everySessionHeader(
  value: unknown, accepts: (header: Readonly<Record<string, unknown>>) => boolean, depth = 0,
): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value) || depth > 6) return false;
  const claims = record(value);
  if (!accepts(claims)) return false;
  for (const field of GROK_BUILD_SESSION_HEADER_KEYS) {
    if (Object.hasOwn(claims, field) && !everySessionHeader(claims[field], accepts, depth + 1)) return false;
  }
  return true;
}

export function matchesSessionClaims(value: unknown, scope: SessionScope): boolean {
  return everySessionHeader(value, claims => {
    if (scope.activity) {
      const idle = scope.activity === 'idle';
      if (idle && reportsActivity(claims)) return false;
      for (const id of [claims.runningPromptId, claims['x.ai/runningPromptId']]) {
        if (id != null && (idle || id !== scope.activity.promptId)) return false;
      }
    }
    if (Object.hasOwn(claims, 'sessionId') && claims.sessionId !== scope.sessionId) return false;
    for (const field of ['cwd', 'currentWorkingDirectory', 'workingDirectory', 'workspace', 'workspaceRoot']) {
      if (Object.hasOwn(claims, field) && claims[field] !== scope.cwd) return false;
    }
    return true;
  });
}
