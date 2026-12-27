// ------------------------------------------------------------------------------------------------
//                contract.ts - Private guest messages and bounded native field checks
// ------------------------------------------------------------------------------------------------

export const home = '/home/sandbox';
export const codexHome = home + '/.codex';
export const workspace = '/workspace/work';

export type Purpose = 'login' | 'work' | 'verify' | 'logout';
export const failureReasons = Object.freeze([
  'device_disabled', 'unavailable', 'identity_mismatch', 'sign_in_required',
  'expired', 'cancelled', 'native_failure', 'invalid_layout',
] as const);
type FailureReason = typeof failureReasons[number];
export const verificationUrl = 'https://auth.openai.com/codex/device';
export const userCodePattern = /^[A-Z0-9]{4}-[A-Z0-9]{4,5}$/u;

export class GuestFailure extends Error {
  constructor(readonly reason: FailureReason = 'native_failure') {
    super(reason);
  }
}

export type GuestMessage =
  | { kind: 'challenge'; verificationUrl: string; userCode: string }
  | { kind: 'identity'; binding: string }
  | { kind: 'completed' }
  | { kind: 'failed'; reason: FailureReason };

export function requireGuest(condition: unknown, reason?: FailureReason): asserts condition {
  if (!condition) throw new GuestFailure(reason);
}

export type Fields = Readonly<Record<string, unknown>>;

export function fields(value: unknown, reason?: FailureReason): Fields {
  requireGuest(typeof value === 'object' && value !== null && !Array.isArray(value), reason);
  return value as Fields;
}

export function isCodexIdentifier(value: unknown): value is string {
  return typeof value === 'string' && /^[!-~]{1,512}$/u.test(value);
}

export function identifier(value: unknown, reason?: FailureReason): string {
  requireGuest(isCodexIdentifier(value), reason);
  return value;
}

// Abort settles the active waiter even when the other side never sends another byte.
export async function waitFor<T>(signal: AbortSignal, result: Promise<T>): Promise<T> {
  signal.throwIfAborted();
  const stopped = Promise.withResolvers<never>();
  const abort = () => stopped.reject(signal.reason);
  signal.addEventListener('abort', abort, { once: true });
  try {
    return await Promise.race([result, stopped.promise]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}
