// ------------------------------------------------------------------------------------------------
//                rejections.ts - Process-wide ownership of SDK-originated rejections
// ------------------------------------------------------------------------------------------------

import { AsyncLocalStorage } from 'node:async_hooks';

type Reporter = (code: string) => void;
interface Guard {
  readonly storage: AsyncLocalStorage<Reporter>;
  readonly restore: () => void;
  references: number;
}

const guardKey = Symbol.for('@agen-ai/provider-cursor/rejection-guard');
const globals: typeof globalThis & { [guardKey]?: Guard } = globalThis;

function cursorRejection(reason: unknown): boolean {
  if (!(reason instanceof Error)) return false;
  try {
    const args: unknown = Reflect.get(reason, 'spawnargs');
    return reason.name === 'WriteIterableClosedError'
      || (reason.name === 'ConnectError' && reason.cause instanceof Error
        && Reflect.get(reason.cause, 'code') === 'ERR_STREAM_WRITE_AFTER_END')
      || (Array.isArray(args) && args.some((arg) => typeof arg === 'string'
        && /\b(?:dump_zsh_state|dump_bash_state|__CURSOR_SANDBOX_ENV_RESTORE)\b/u.test(arg)));
  } catch {
    return false;
  }
}

function newGuard(): Guard {
  const storage = new AsyncLocalStorage<Reporter>();
  const original = process.emit;
  const descriptor = Object.getOwnPropertyDescriptor(process, 'emit');
  let active = true;
  const emit = function (this: NodeJS.Process, event: string | symbol, ...args: unknown[]): boolean {
    const report = active && this === process && event === 'unhandledRejection' ? storage.getStore() : undefined;
    if (report && cursorRejection(args[0])) {
      report('cursor_sdk_unhandled_rejection');
      return true;
    }
    return Reflect.apply(original, this, [event, ...args]);
  };
  Object.defineProperty(process, 'emit', { configurable: true, writable: true, value: emit });
  return {
    storage, references: 0,
    restore() {
      active = false;
      storage.disable();
      if (!Object.is(process.emit, emit)) return;
      if (descriptor) Object.defineProperty(process, 'emit', descriptor);
      else Reflect.deleteProperty(process, 'emit');
    },
  };
}

function outsideCursorRejectionGuard<T>(operation: () => T): T {
  const guard = globals[guardKey];
  return guard ? guard.storage.exit(operation) : operation();
}

export function observeCursorApplication<T>(observer: () => T, onFailure: (cause: unknown, synchronous: boolean) => void): T | undefined {
  return outsideCursorRejectionGuard(() => {
    try {
      const result = observer();
      if (result !== null && (typeof result === 'object' || typeof result === 'function')) {
        void new Promise((resolve) => { resolve(result); }).catch((cause: unknown) => onFailure(cause, false));
      }
      return result;
    } catch (cause) {
      onFailure(cause, true);
      return undefined;
    }
  });
}

export function awaitCursorApplication<T>(observer: () => T | Promise<T>, onFailure: (cause: unknown) => void) {
  const observed = observeCursorApplication(() => Promise.resolve(observer()), onFailure);
  const failed = { kind: 'failed' } as const;
  return observed?.then(value => ({ kind: 'returned' as const, value }), () => failed) ?? Promise.resolve(failed);
}

export function acquireCursorRejectionGuard(report: Reporter) {
  const guard = globals[guardKey] ??= newGuard();
  guard.references++;
  let released = false;
  return {
    run: <T>(operation: () => T): T => guard.storage.run(report, operation),
    release() {
      if (released) return;
      released = true;
      if (--guard.references !== 0) return;
      guard.restore();
      delete globals[guardKey];
    },
  };
}
