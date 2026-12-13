// ------------------------------------------------------------------------------------------------
//                ledger.ts - One instance's native work and fences, admitted and ended synchronously - Dependencies: host errors
// ------------------------------------------------------------------------------------------------

import { AgentHostCleanupError, AgentHostError, cleanupError } from "./errors.js";
import { issuedReason } from "./failures.js";

/**
 * `preflight` an opening's catalog read; `open` a native opening; `read` a catalog or sign-in read; `turn` a turn's
 * output reader; `dispatch` a request resolution; `control` an interruption or steering; `close` a session close or an
 * opening's cleanup; `login` a login attempt's output reader; `command` a login cancel, input or sign-out.
 */
export type NativeKind = "preflight" | "open" | "read" | "turn" | "dispatch" | "control" | "close" | "login" | "command";

/**
 * How disposal treats an entry. `work` is aborted, including work that starts after disposal began; `admitted` is
 * refused once disposal began and joined before it; `teardown` is always admitted and joined.
 */
export type Admission = "work" | "admitted" | "teardown";

/**
 * Native work the harness has not confirmed ended: `opening` a failed opening's live session, `sign_in` a login or
 * sign-out still running in the harness, `session` a session whose native close failed.
 */
export type FenceKind = "opening" | "sign_in" | "session";

export interface Fence {
  readonly kind: FenceKind;
  /** The session the fence belongs to, which keeps that session from being reused. */
  readonly subject?: string;
  /** Retries the owner's native cleanup; the fence clears when that succeeds. */
  readonly cleanup: AgentHostCleanupError;
  readonly live: () => boolean;
  /**
   * Clears the fence once the harness confirmed its native work ended; `after` is what that confirmation still joins
   * (an attempt's reader), which a retry of the cleared fence's owner joins instead of resolving at once.
   */
  readonly clear: (after?: Promise<unknown>) => void;
}

export interface NativeEntry {
  /** Host-owned; aborts with the caller's signal, the owner's own abort and, for `work`, disposal. */
  readonly signal: AbortSignal;
  readonly abort: (reason: unknown) => void;
  /** Called once the native call has been made, so work admitted during disposal reaches the harness before its abort. */
  readonly started: () => void;
  /** Ends the entry once the harness settled it definitively; a no-op once it ended or became a fence. */
  readonly done: () => void;
  /** Replaces the entry with a fence in the same tick, for native work whose settlement is uncertain. */
  readonly fence: (kind: FenceKind, errors: readonly unknown[], retry: () => Promise<void>, subject?: string) => Fence;
}

/** The caller's abort reaches the provider as a reason of the host's own: the caller's reason object stays the caller's. */
const callerAborted = () => new DOMException("The caller aborted the operation.", "AbortError");

export function createInstanceLedger(disposedError: () => AgentHostError) {
  const disposal = new AbortController();
  const entries = new Set<Readonly<{ kind: NativeKind; subject?: string }>>();
  const fences = new Set<Fence>();
  const watchers = new Set<() => void>();
  const fenceListeners = new Set<(fence: Fence) => void>();
  const changed = () => { for (const watcher of [...watchers]) watcher(); };
  const busy = (kinds: readonly NativeKind[]) => [...entries].some((entry) => kinds.includes(entry.kind));
  const fenced = (kinds: readonly FenceKind[]) => [...fences].filter((fence) => kinds.includes(fence.kind));

  const addFence = (kind: FenceKind, errors: readonly unknown[], retry: () => Promise<void>, subject?: string): Fence => {
    let settledBy: Promise<unknown> = Promise.resolve();
    const fence: Fence = Object.freeze({
      kind,
      ...(subject === undefined ? {} : { subject }),
      cleanup: cleanupError(errors, async () => {
        if (!fences.has(fence)) return void await settledBy.catch(() => undefined);
        await retry();
        fence.clear();
      }),
      live: () => fences.has(fence),
      clear: (after?: Promise<unknown>) => {
        if (!fences.delete(fence)) return;
        if (after !== undefined) settledBy = after;
        changed();
      },
    });
    fences.add(fence);
    for (const listener of [...fenceListeners]) listener(fence);
    changed();
    return fence;
  };

  /** `subject` names the session the entry works on, so reuse can ask whether any native work or fence remains for it. */
  const start = (kind: NativeKind, admission: Admission, caller?: AbortSignal, subject?: string): NativeEntry => {
    if (admission === "admitted" && disposal.signal.aborted) throw disposedError();
    const entry = Object.freeze({ kind, ...(subject === undefined ? {} : { subject }) });
    const controller = new AbortController();
    const unlinks: (() => void)[] = [];
    const link = (source: AbortSignal | undefined, reason: () => unknown) => {
      if (source === undefined) return;
      const onAbort = () => controller.abort(reason());
      if (source.aborted) return onAbort();
      source.addEventListener("abort", onAbort, { once: true });
      unlinks.push(() => source.removeEventListener("abort", onAbort));
    };
    entries.add(entry);
    link(caller, callerAborted);
    const end = () => {
      if (!entries.delete(entry)) return false;
      for (const unlink of unlinks) unlink();
      return true;
    };
    return Object.freeze({
      signal: controller.signal,
      abort: (reason: unknown) => controller.abort(reason),
      started: () => { if (admission === "work" && entries.has(entry)) link(disposal.signal, () => disposal.signal.reason); },
      done: () => { if (end()) changed(); },
      fence: (fenceKind: FenceKind, errors: readonly unknown[], retry: () => Promise<void>, subject?: string) => {
        end();
        return addFence(fenceKind, errors, retry, subject);
      },
    });
  };

  /** Settles once `ready` holds, checked after every entry or fence change. */
  const until = (ready: () => boolean): Promise<void> => new Promise<void>((resolve) => {
    const check = () => {
      if (!ready()) return;
      watchers.delete(check);
      resolve();
    };
    watchers.add(check);
    check();
  });
  const drained = () => until(() => entries.size === 0);

  return Object.freeze({
    start,
    fence: addFence,
    busy,
    fences: (...kinds: readonly FenceKind[]) => fenced(kinds.length === 0 ? ["opening", "sign_in", "session"] : kinds),
    /** Login admission: settles once no native opening, its catalog read or a login command is in flight. */
    openingsSettled: () => until(() => !busy(["preflight", "open"])),
    commandsSettled: () => until(() => !busy(["command"])),
    /** No native work and no fence remains for `subject`: the only ledger state a session's reuse consults. */
    quiet: (subject: string) => ![...entries].some((entry) => entry.subject === subject) && ![...fences].some((fence) => fence.subject === subject),
    /**
     * Disposal's admission transition: from this tick, `admitted` work is refused and every `work` entry is aborted. The
     * join it returns is the only way to wait for every entry to end, so no caller joins work before its abort was sent.
     */
    beginDisposal: (): (() => Promise<void>) => {
      if (!disposal.signal.aborted) disposal.abort(issuedReason(disposedError()));
      return drained;
    },
    disposing: () => disposal.signal.aborted,
    /** Reports each fence as it appears, in the tick its native work failed. */
    onFence(listener: (fence: Fence) => void): () => void {
      fenceListeners.add(listener);
      return () => fenceListeners.delete(listener);
    },
    idle: () => entries.size === 0,
    clean: () => entries.size === 0 && fences.size === 0,
  });
}

export type InstanceLedger = ReturnType<typeof createInstanceLedger>;
