// ------------------------------------------------------------------------------------------------
//                admission.ts - One synchronous claim and native send per approved launch
// ------------------------------------------------------------------------------------------------

import { ControlError, type ControlApproval, type ControlOptions, type ControlPhase, type ControlScope } from './types.js';

type AuthorityReader = ControlOptions<string>['readAuthority'];

interface AdmissionInput<P extends string> extends Pick<ControlOptions<P>, 'readAuthority' | 'readApproval'> {
  readonly scope: ControlScope;
  readonly authority: string;
  readonly approval: ControlApproval<P>;
  readonly expiresAtMs: number;
  readonly now?: () => number;
  readonly monotonicNow?: () => number;
}

// ------------------------------------------------------------------------------------------------
//                Host reads
// ------------------------------------------------------------------------------------------------

/** A callback error can contain private data. Observe unexpected rejections without publishing their cause. */
function readSync<T>(read: () => T, phase: ControlPhase): T {
  try {
    const value = read();
    if ((typeof value !== 'object' || value === null) && typeof value !== 'function') return value;
    if (!('then' in value)) return value;
    void Promise.resolve(value).catch(() => undefined);
  } catch {
    // A throwing accessor or callback has the same public outcome as an asynchronous read.
  }
  throw new ControlError('unavailable', phase);
}

/** Provider checks can reject a specific field. Only propagate our closed error vocabulary. */
export function checkControlSource(check: () => void, phase: ControlPhase) {
  const result = readSync(() => {
    try { return check(); }
    catch (error) { if (error instanceof ControlError) return error; throw error; }
  }, phase);
  if (result instanceof ControlError) throw result;
}

/** Read only the permitted own data fields, without invoking any getters. */
export function readControlInput<T extends object>(input: T, keys: readonly (keyof T)[]): T {
  const prototype = Object.getPrototypeOf(input);
  if (prototype !== Object.prototype && prototype !== null) throw new TypeError('Expected a plain control input.');
  const result: Record<string, unknown> = Object.create(null);
  for (const key of Reflect.ownKeys(input)) {
    const descriptor = Object.getOwnPropertyDescriptor(input, key);
    if (typeof key !== 'string' || !keys.some((known) => known === key) || !descriptor?.enumerable || !('value' in descriptor)) {
      throw new TypeError('Invalid control property.');
    }
    result[key] = descriptor.value;
  }
  return result as T;
}

function validAuthority(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 1024
    && value.trim() === value && value.isWellFormed() && !/\p{Cc}/u.test(value);
}

export function readControlAuthority(
  readAuthority: AuthorityReader, instanceId: ControlScope['instanceId'], phase: ControlPhase = 'discover',
): string {
  const value = readSync(() => readAuthority(instanceId), phase);
  if (!validAuthority(value)) throw new ControlError('unavailable', phase);
  return value;
}

// ------------------------------------------------------------------------------------------------
//                Launch lifetime
// ------------------------------------------------------------------------------------------------

export function createControlAdmission<P extends string>({
  scope, authority, approval, readAuthority, readApproval, expiresAtMs,
  now = Date.now, monotonicNow = () => performance.now(),
}: AdmissionInput<P>) {
  const { instanceId, sessionId, workingDirectory } = scope;
  const bound = Object.freeze({ instanceId, sessionId, workingDirectory });
  if (!validAuthority(authority) || !Number.isSafeInteger(expiresAtMs) || !approval || typeof approval !== 'object') {
    throw new ControlError('invalid', 'prepare');
  }

  // Anchor the elapsed budget at preparation. Time spent waiting for host consent counts too.
  const startTick = readSync(monotonicNow, 'prepare');
  const startWall = readSync(now, 'prepare');
  if (!Number.isFinite(startTick) || !Number.isSafeInteger(startWall)) throw new ControlError('unavailable', 'prepare');
  if (startWall >= expiresAtMs) throw new ControlError('expired', 'prepare');
  let cutoff = expiresAtMs;
  let lastTick = startTick;
  let lastWall = startWall;
  let state: 'prepared' | 'checking' | 'claimed' | 'reserved' | 'revoked' = 'prepared';

  const revoked = new AbortController();
  function revoke() {
    state = 'revoked';
    revoked.abort();
  }

  function assertActive(phase: ControlPhase): void {
    if (state === 'revoked') throw new ControlError('canceled', phase);
  }

  function checkTime(phase: ControlPhase): void {
    const wall = readSync(now, phase);
    const tick = readSync(monotonicNow, phase);
    assertActive(phase);
    if (!Number.isSafeInteger(wall) || !Number.isFinite(tick)) throw new ControlError('unavailable', phase);
    if (wall < lastWall || tick < lastTick) throw new ControlError('stale', phase);
    if (wall >= cutoff || tick - startTick >= cutoff - startWall) throw new ControlError('expired', phase);
    lastWall = wall;
    lastTick = tick;
  }

  function admit(action: 'claim' | 'check' | 'reserve', phase: 'open' | 'send', verify?: () => void): void {
    // A host callback may catch a nested failure. Revoke the outer attempt before returning control to it.
    if (state === 'checking') revoke();
    assertActive(phase);
    // A native approval or question can arrive after dispatch. Revalidate consent
    // for its answer without ever reopening the reserved primary input.
    const reserved = state === 'reserved';
    if ((reserved && action !== 'check') || (action === 'claim' && state === 'claimed')) throw new ControlError('reused', phase);
    try {
      if (action !== 'claim' && state !== 'claimed' && !reserved) throw new ControlError('denied', phase);
      state = 'checking';
      checkTime(phase);
      const choice = readSync(() => readApproval(bound), phase);
      assertActive(phase);
      if (choice !== approval) throw new ControlError('denied', phase);
      const revision = readControlAuthority(readAuthority, instanceId, phase);
      assertActive(phase);
      if (revision !== authority) throw new ControlError('stale', phase);
      verify?.();
      checkTime(phase);
      state = reserved || action === 'reserve' ? 'reserved' : 'claimed';
    } catch (error) {
      revoke();
      throw error;
    }
  }

  return Object.freeze({
    claim: (verify?: () => void) => admit('claim', 'open', verify),
    // Tighten the same two-clock budget for the turn, including later grants.
    // The caller's deadline cannot extend the approval or restart either clock.
    limitTo(deadlineMs: number) {
      if (state !== 'claimed') throw new ControlError('denied', 'send');
      if (!Number.isSafeInteger(deadlineMs)) throw new ControlError('invalid', 'send');
      cutoff = Math.min(cutoff, deadlineMs);
    },
    check: (verify?: () => void, phase: 'open' | 'send' = 'open') => admit('check', phase, verify),
    reserveSend: (verify?: () => void) => admit('reserve', 'send', verify),
    approvalSignal: revoked.signal, revoke,
  });
}
