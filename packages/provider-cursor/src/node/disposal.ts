// ------------------------------------------------------------------------------------------------
//                disposal.ts - An instance's disposal: one attempt at a time over everything it owes
// ------------------------------------------------------------------------------------------------
// A call joins a disposal under way. Otherwise it publishes its attempt before the instance's abort
// runs its listeners, so a disposal one of them asks for joins it. The attempt closes every session,
// retries every orphaned close, disposes the authentication port, and waits for every opening,
// configuration change, sent call and close attempt registered before or while it runs, a user's
// close retry included. It seals only when one synchronous pass finds nothing pending or retryable.
// A creation with no handle can still leave permanent debt. Each call has its own deadline (cleanup.ts).

import { cursorCleanupCompleted, cursorCleanupOwed, cursorCleanupResult, withinCursorDeadline, type CursorCleanup } from './cleanup.js';
import type { CursorNative } from './native.js';

export interface CursorDisposalInput {
  readonly deadlineMs: number;
  readonly abort: () => void;
  readonly auth: { dispose: () => unknown };
  readonly sessions: { keys: () => Iterable<() => Promise<void>>; readonly size: number };
  readonly orphaned: Set<() => Promise<void>>;
  readonly unclaimedCreations: ReadonlySet<symbol>;
  // Work disposal waits for but does not judge: openings, configuration changes and close attempts.
  readonly pending: () => Iterable<Promise<unknown>>;
  readonly native: CursorNative;
  readonly credentialGuard: { cancelDiscovery: () => void; release: () => void };
}

export function createCursorDisposal(input: CursorDisposalInput) {
  const { auth, sessions, orphaned, native, credentialGuard } = input;
  let attempt: Promise<CursorCleanup> | undefined;
  let sealed: CursorCleanup | undefined;

  async function run(): Promise<CursorCleanup> {
    const attempted = new Set<object>();
    let authOwed = false;
    // Each step starts within the pass, so a session close asks its run to cancel before discovery stops.
    const owe = (owner: object, work: () => unknown) => {
      attempted.add(owner);
      return new Promise((resolve) => { resolve(work()); }).then(() => undefined, (cause: unknown) => {
        if (owner === auth) { authOwed = true; native.failure(cause, 'dispose authentication'); }
      });
    };
    const settled = (work: Promise<unknown>) => work.then(() => undefined, () => undefined);
    const owed = () => [
      ...attempted.has(auth) ? [] : [owe(auth, () => auth.dispose())],
      ...[...sessions.keys()].filter((session) => !attempted.has(session))
        .map((session) => owe(session, session)),
      ...[...orphaned].filter((close) => !attempted.has(close))
        .map((close) => owe(close, async () => { await close(); orphaned.delete(close); })),
      ...[...input.pending(), ...native.sent()].map(settled),
    ];
    // Each session close has already asked its run to cancel before discovery stops.
    let pending = owed();
    credentialGuard.cancelDiscovery();
    for (; pending.length; pending = owed()) await Promise.all(pending);
    if (authOwed || sessions.size > 0 || orphaned.size > 0) return cursorCleanupOwed;
    // All openings have settled. Without a returned handle the driver cannot safely identify
    // the reservation. Release process guards, but never confirm or retry that creation.
    sealed = input.unclaimedCreations.size ? cursorCleanupOwed : cursorCleanupCompleted;
    credentialGuard.release();
    native.release();
    return sealed;
  }

  return () => {
    let leave: ReturnType<CursorNative['joinSentWrites']> | undefined;
    const receipt = withinCursorDeadline(input.deadlineMs, () => {
      leave = native.joinSentWrites();
      if (attempt) return attempt;
      if (sealed) return Promise.resolve(sealed);
      const entered = Promise.withResolvers<void>();
      const current: Promise<CursorCleanup> = entered.promise.then(run).finally(() => { if (attempt === current) attempt = undefined; });
      attempt = current;
      input.abort();
      entered.resolve();
      return current;
    }, () => leave?.(true));
    return cursorCleanupResult(receipt.then(result => { leave?.(false); return result; }));
  };
}
