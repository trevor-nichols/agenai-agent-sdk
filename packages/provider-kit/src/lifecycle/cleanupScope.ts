// ------------------------------------------------------------------------------------------------
//                cleanupScope.ts - Exhaustive LIFO asynchronous cleanup - Dependencies: none
// ------------------------------------------------------------------------------------------------

const DEFAULT_MAXIMUM_CLEANUP_OPERATIONS = 256;

// ------------------------------------------------------------------------------------------------
//                Contracts
// ------------------------------------------------------------------------------------------------

export type CleanupOperation = () => void | Promise<void>;

export type CleanupScopeErrorKind =
  | 'invalid_limit'
  | 'already_disposed'
  | 'overflow'
  | 'cleanup_failed';

export class CleanupScopeError extends Error {
  readonly failures: readonly unknown[];
  readonly failureCount: number;

  constructor(
    readonly kind: CleanupScopeErrorKind,
    failures: readonly unknown[] = [],
  ) {
    super(`Cleanup scope ${kind.replaceAll('_', ' ')}.`);
    this.name = 'CleanupScopeError';
    this.failures = Object.freeze([...failures]);
    this.failureCount = this.failures.length;
  }
}

export interface CleanupScope {
  readonly defer: (operation: CleanupOperation) => void;
  readonly dispose: () => Promise<void>;
}

export interface CreateCleanupScopeOptions {
  readonly maximumOperations?: number;
}

interface CleanupEntry {
  readonly operation: CleanupOperation;
}

// ------------------------------------------------------------------------------------------------
//                Scope
// ------------------------------------------------------------------------------------------------

export function createCleanupScope(
  options: CreateCleanupScopeOptions = {},
): CleanupScope {
  const maximumOperations =
    options.maximumOperations ?? DEFAULT_MAXIMUM_CLEANUP_OPERATIONS;
  if (!Number.isSafeInteger(maximumOperations) || maximumOperations <= 0) {
    throw new CleanupScopeError('invalid_limit');
  }

  const entries: CleanupEntry[] = [];
  let disposalStarted = false;
  let activeDisposal: Promise<void> | null = null;
  let completedDisposal: Promise<void> | null = null;

  return Object.freeze({
    defer(operation: CleanupOperation): void {
      if (disposalStarted) throw new CleanupScopeError('already_disposed');
      if (entries.length >= maximumOperations) {
        throw new CleanupScopeError('overflow');
      }
      entries.push(Object.freeze({ operation }));
    },
    dispose(): Promise<void> {
      if (completedDisposal) return completedDisposal;
      if (activeDisposal) return activeDisposal;
      disposalStarted = true;
      const attemptedEntries = [...entries].reverse();
      const attempt = (async () => {
        const failures: unknown[] = [];
        const failedEntries = new Set<CleanupEntry>();
        for (const entry of attemptedEntries) {
          try {
            await entry.operation();
          } catch (error) {
            failures.push(error);
            failedEntries.add(entry);
          }
        }
        entries.splice(
          0,
          entries.length,
          ...entries.filter((entry) => failedEntries.has(entry)),
        );
        if (failures.length > 0) {
          throw new CleanupScopeError('cleanup_failed', failures);
        }
      })();
      activeDisposal = attempt;
      void attempt.then(
        () => {
          completedDisposal = attempt;
          activeDisposal = null;
        },
        () => {
          activeDisposal = null;
        },
      );
      return attempt;
    },
  });
}
