// ------------------------------------------------------------------------------------------------
//                capacityLimiter.ts - Exact keyed capacity ownership - Dependencies: none
// ------------------------------------------------------------------------------------------------

// ------------------------------------------------------------------------------------------------
//                Contracts
// ------------------------------------------------------------------------------------------------

export type CapacityLimiterErrorKind =
  | 'invalid_limit'
  | 'duplicate_owner'
  | 'capacity_exhausted';

export class CapacityLimiterError extends Error {
  constructor(readonly kind: CapacityLimiterErrorKind) {
    super(`Capacity limiter ${kind.replaceAll('_', ' ')}.`);
    this.name = 'CapacityLimiterError';
  }
}

export interface CapacityLease {
  readonly release: () => void;
}

export interface CapacityLimiterInspection<TOwner> {
  readonly maximum: number;
  readonly activeCount: number;
  readonly activeOwners: readonly TOwner[];
}

export interface CapacityLimiter<TOwner> {
  readonly acquire: (owner: TOwner) => CapacityLease;
  readonly inspect: () => CapacityLimiterInspection<TOwner>;
}

// ------------------------------------------------------------------------------------------------
//                Limiter
// ------------------------------------------------------------------------------------------------

export function createCapacityLimiter<TOwner>(
  maximum: number,
): CapacityLimiter<TOwner> {
  if (!Number.isSafeInteger(maximum) || maximum <= 0) {
    throw new CapacityLimiterError('invalid_limit');
  }

  const activeOwners = new Set<TOwner>();

  return Object.freeze({
    acquire(owner: TOwner): CapacityLease {
      if (activeOwners.has(owner)) {
        throw new CapacityLimiterError('duplicate_owner');
      }
      if (activeOwners.size >= maximum) {
        throw new CapacityLimiterError('capacity_exhausted');
      }
      activeOwners.add(owner);
      let released = false;
      return Object.freeze({
        release(): void {
          if (released) return;
          released = true;
          activeOwners.delete(owner);
        },
      });
    },
    inspect(): CapacityLimiterInspection<TOwner> {
      return Object.freeze({
        maximum,
        activeCount: activeOwners.size,
        activeOwners: Object.freeze([...activeOwners]),
      });
    },
  });
}
