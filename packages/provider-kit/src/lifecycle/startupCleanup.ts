// ------------------------------------------------------------------------------------------------
//                startupCleanup.ts - Owner of native resources that outlive a failed startup
// ------------------------------------------------------------------------------------------------

/** Retains native startup resources when their first cleanup attempt fails. */
export class ProviderStartupCleanupError extends AggregateError {
  constructor(
    failures: readonly unknown[],
    readonly retryCleanup: () => Promise<void>,
  ) {
    super(failures, 'Provider startup failed with native cleanup still pending.');
    this.name = 'ProviderStartupCleanupError';
  }
}

export class ProviderStartupCleanupCapacityError extends Error {
  readonly reasonCode = 'provider_startup_cleanup_capacity_exhausted';

  constructor() {
    super('Provider startup cleanup owner capacity is exhausted.');
    this.name = 'ProviderStartupCleanupCapacityError';
  }
}

export class ProviderStartupCleanupDisposedError extends Error {
  readonly reasonCode = 'provider_startup_cleanup_owner_disposed';

  constructor() {
    super('Provider startup cleanup owner has been disposed.');
    this.name = 'ProviderStartupCleanupDisposedError';
  }
}

export interface ProviderStartupCleanupOwner {
  readonly drain: () => Promise<void>;
  readonly dispose: () => Promise<void>;
  readonly run: <Value>(operation: () => Promise<Value>) => Promise<Value>;
}

/**
 * Owns cleanup transactions which outlived a failed public session operation.
 *
 * Cleanup retries are demand driven by the adapter or instance owner. There is
 * one in-flight drain, and the retained transaction count is bounded by the
 * host's admitted native-session capacity.
 */
export function createProviderStartupCleanupOwner(maximumPending: number): ProviderStartupCleanupOwner {
  if (!Number.isSafeInteger(maximumPending) || maximumPending < 1) {
    throw new RangeError('Provider startup cleanup capacity must be a positive safe integer.');
  }
  const retained: Array<Readonly<{
    error: ProviderStartupCleanupError;
    release: () => void;
  }>> = [];
  const activeTransactions = new Set<Promise<unknown>>();
  let availableCapacity: number = maximumPending;
  let activeDrain: Promise<void> | null = null;
  let activeDispose: Promise<void> | null = null;
  let closed = false;

  const acquire = (): (() => void) => {
    if (availableCapacity === 0) throw new ProviderStartupCleanupCapacityError();
    availableCapacity -= 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      availableCapacity += 1;
    };
  };

  const drain = (): Promise<void> => {
    if (activeDrain) return activeDrain;
    let resolveAttempt!: () => void;
    let rejectAttempt!: (error: unknown) => void;
    const attempt = new Promise<void>((resolve, reject) => {
      resolveAttempt = resolve;
      rejectAttempt = reject;
    });
    activeDrain = attempt;

    const run = async (): Promise<void> => {
      const batch = retained.splice(0, retained.length);
      if (batch.length === 0) return;
      const results = await Promise.allSettled(
        batch.map((entry) => entry.error.retryCleanup()),
      );
      const failed: typeof batch = [];
      results.forEach((result, index) => {
        const entry = batch[index];
        if (!entry) return;
        if (result.status === 'fulfilled') {
          entry.release();
        } else {
          failed.push(entry);
        }
      });
      if (failed.length > 0) {
        retained.unshift(...failed);
        if (failed.length === 1) throw failed[0]!.error;
        throw new AggregateError(
          failed.map((entry) => entry.error),
          'Provider startup cleanup transactions remain pending.',
        );
      }
    };
    void run().then(
      () => {
        resolveAttempt();
        if (activeDrain === attempt) activeDrain = null;
      },
      (error: unknown) => {
        rejectAttempt(error);
        if (activeDrain === attempt) activeDrain = null;
      },
    );
    return attempt;
  };

  const run = async <Value>(operation: () => Promise<Value>): Promise<Value> => {
    if (closed) throw new ProviderStartupCleanupDisposedError();
    if (activeTransactions.size >= maximumPending) {
      throw new ProviderStartupCleanupCapacityError();
    }
    const transaction = (async (): Promise<Value> => {
      await drain();
      if (closed) throw new ProviderStartupCleanupDisposedError();
      const release = acquire();
      try {
        const value = await operation();
        release();
        return value;
      } catch (error) {
        if (error instanceof ProviderStartupCleanupError) {
          retained.push({ error, release });
        } else {
          release();
        }
        throw error;
      }
    })();
    activeTransactions.add(transaction);
    void transaction.then(
      () => activeTransactions.delete(transaction),
      () => activeTransactions.delete(transaction),
    );
    return transaction;
  };

  const dispose = (): Promise<void> => {
    if (activeDispose) return activeDispose;
    closed = true;
    const attempt = (async (): Promise<void> => {
      while (activeTransactions.size > 0) {
        await Promise.allSettled([...activeTransactions]);
      }
      await drain();
    })();
    activeDispose = attempt;
    void attempt.then(
      () => { if (activeDispose === attempt) activeDispose = null; },
      () => { if (activeDispose === attempt) activeDispose = null; },
    );
    return attempt;
  };

  return Object.freeze({ dispose, drain, run });
}
