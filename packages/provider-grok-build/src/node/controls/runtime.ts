// ------------------------------------------------------------------------------------------------
//                runtime.ts - One reserved Grok process and its positive session ownership evidence
// ------------------------------------------------------------------------------------------------

import { containsHostSensitiveMaterial, ControlError, controlReason, type ControlReasonCode } from '@agen-ai/provider-kit';
import type { ControlExecution } from '@agen-ai/provider-kit/node';

import type { GrokBuildControlField, GrokBuildControlMenu, GrokBuildControlSelection } from '../../controlTypes.js';
import type { GrokBuildCredentialGuard } from '../credentials.js';
import type { GrokBuildControlLaunch } from './launch.js';
import type { createGrokBuildAssignment } from './assignment.js';
import { createGrokBuildPairs } from './pairs.js';

export type GrokBuildExecution = ControlExecution<GrokBuildControlSelection, GrokBuildControlField, 'grok_build'>;

interface Reservation {
  readonly route: 'harness-login' | 'api-key';
  readonly account: (identity: Readonly<Record<string, string>>) => void;
  readonly reservationId?: string;
  readonly assignment?: ReturnType<typeof createGrokBuildAssignment>;
  readonly workingDirectory: string;
  readonly launch: GrokBuildControlLaunch;
  readonly execution?: GrokBuildExecution;
  readonly menu?: GrokBuildControlMenu;
  readonly check: () => void;
}

export interface GrokBuildControlRuntime extends Reservation {
  readonly version: string;
  readonly nativeSessionId: string | undefined;
  readonly pairs: ReturnType<typeof createGrokBuildPairs>;
  readonly safe: (value: string) => boolean;
  readonly guard: (check: () => void) => void;
  readonly invalidate: (field?: GrokBuildControlField, code?: ControlReasonCode) => void;
  /** Called at the final write of session/new. A lost reply is an unresolved reservation. */
  readonly pending: () => void;
  /** Only after session/new and the independent idle workspace observation agree. */
  readonly owned: () => void;
  readonly dispatched: () => void;
  readonly sent: () => boolean;
  readonly canClose: () => boolean;
  readonly closed: () => void;
}

export function reserveGrokBuild(input: Reservation, credentials?: GrokBuildCredentialGuard) {
  let state: 'reserved' | 'pending' | 'owned' | 'closed' = 'reserved';
  let invalid = false;
  let sent = false;
  const guards: (() => void)[] = [];
  function checkSource() {
    input.launch.check();
    if (invalid) throw new ControlError('stale', input.execution ? 'open' : 'discover');
    for (const check of guards) check();
  }
  const control: GrokBuildControlRuntime = {
    ...input, version: input.launch.version,
    get nativeSessionId() { return input.assignment?.id ?? input.reservationId; },
    get pairs() { return pairs; },
    safe(value) { return !containsHostSensitiveMaterial(value) && (!credentials || credentials.redact(value) === value); },
    check() { input.check(); checkSource(); },
    guard(check) { guards.push(check); },
    invalidate(field, code = 'mismatch') {
      invalid = true;
      const observer = input.execution?.observer;
      if (observer && observer.receipt().cleanup !== 'confirmed' && observer.receipt().send !== 'refused') {
        observer.invalidate(controlReason(code, 'observe', field));
      }
    },
    pending() {
      if (state !== 'reserved') throw new ControlError('reused', 'open');
      state = 'pending';
    },
    owned() {
      if (state !== 'pending') throw new ControlError('mismatch', 'open');
      state = 'owned';
    },
    dispatched() { sent = true; },
    sent: () => sent,
    canClose: () => state === 'owned',
    closed() {
      if (state !== 'owned') throw new ControlError('mismatch', 'cleanup');
      state = 'closed';
    },
  };
  const pairs: ReturnType<typeof createGrokBuildPairs> = createGrokBuildPairs(control);
  return { control, checkSource, owed: () => state === 'pending' || state === 'owned' };
}
