// ------------------------------------------------------------------------------------------------
//                assignment.ts - Prove one newly assigned local Grok session before use or close
// ------------------------------------------------------------------------------------------------

import type { AcpClient, AcpRequestOptions } from '@agen-ai/acp-transport';
import { ControlError } from '@agen-ai/provider-kit';

import { isGrokBuildReservationId } from '../../controlTypes.js';
import { GROK_BUILD_SESSIONS_LIST_METHOD } from '../acpExtensions.js';
import { recordGrokBuildValue as record } from '../nativeShape.js';
import { matchesSessionClaims } from './sessionClaims.js';

type Phase = 'discover' | 'open' | 'send';
type Claims = Readonly<Record<string, unknown>>;

// Only the complete local inventory can attest absence. A partial or dual envelope
// must never turn into an empty page. Never retain the roster or publish its data.
function roster(value: unknown, phase: Phase) {
  const outer = record(value);
  const result = record(outer.result);
  if (Object.keys(outer).length !== 1 || Object.keys(result).length !== 1 || !Array.isArray(result.sessions)) {
    throw new ControlError('incomplete', phase, 'sessionIdentity');
  }
  return result.sessions;
}

function soleResident(value: unknown, phase: Phase, sessionId: string, cwd: string) {
  const rows = roster(value, phase);
  const row = record(rows[0]);
  if (rows.length !== 1 || row.sessionId !== sessionId || row.cwd !== cwd
    || row.activity !== 'idle' || row.resident !== true || record(row.origin).kind !== 'local'
    || !matchesSessionClaims(row, { cwd, sessionId, activity: 'idle' })) {
    throw new ControlError('mismatch', phase, 'sessionIdentity');
  }
  // Only identity and idleness establish ownership. Check settings separately,
  // with the same readers as session/info, after cleanup has a verified owner.
  return row;
}

/** The creation result identifies a candidate only. No ownership is conveyed by setup notifications. */
export function createGrokBuildAssignment(
  cwd: string, phase: 'discover' | 'open', claim: (id: string) => void,
) {
  let candidate: string | undefined;
  let verified = false;
  let hasDetailModel = false;

  return {
    get id() { return candidate; },
    async preflight(client: AcpClient, options: AcpRequestOptions) {
      const before = await client.request(GROK_BUILD_SESSIONS_LIST_METHOD, {}, options);
      if (roster(before, phase).length) throw new ControlError('reused', phase, 'sessionIdentity');
    },
    identify(response: Claims, protocolId: string | undefined, safe: (value: string) => boolean) {
      const { sessionId } = response;
      const meta = record(response._meta);
      const detail = record(meta['x.ai/sessionDetail']);
      if (candidate || !isGrokBuildReservationId(sessionId) || sessionId === protocolId || !safe(sessionId)
        || meta.currentWorkingDirectory !== cwd || detail.cwd !== cwd || detail.sessionId !== sessionId
        || !matchesSessionClaims(response, { cwd, sessionId, activity: 'idle' })) {
        throw new ControlError('mismatch', phase, 'sessionIdentity');
      }
      claim(sessionId);
      candidate = sessionId;
      // The opening settings reader checks the value. Here we also require its presence.
      hasDetailModel = typeof detail.currentModelId === 'string';
      return sessionId;
    },
    async corroborate(client: AcpClient, options: AcpRequestOptions, owned: () => void) {
      const id = candidate;
      if (!id || verified) throw new ControlError('invalid', phase, 'sessionIdentity');
      let resident: Claims | undefined;
      await client.request(GROK_BUILD_SESSIONS_LIST_METHOD, {}, {
        ...options,
        onResponseReceived(reply) {
          if (reply.kind !== 'result') return;
          try { resident = soleResident(reply.result, phase, id, cwd); }
          catch { return; }
          verified = true;
          owned();
        },
      });
      if (!resident) throw new ControlError('mismatch', phase, 'sessionIdentity');
      if (!hasDetailModel) throw new ControlError('mismatch', phase, 'model');
      return resident;
    },
    async verifyRoster(client: AcpClient, options: AcpRequestOptions) {
      if (!candidate || !verified) throw new ControlError('incomplete', 'send', 'sessionIdentity');
      const result = await client.request(GROK_BUILD_SESSIONS_LIST_METHOD, {}, options);
      return soleResident(result, 'send', candidate, cwd);
    },
  };
}
