// ------------------------------------------------------------------------------------------------
//                recentStrings.ts - Recently used strings, the least recently used dropped first past a budget
// ------------------------------------------------------------------------------------------------

/** Strings and their values, the least recently used dropped first once their characters pass `budget`. */
export function recentStrings<V = string | undefined>(budget: number, weigh: (value: V | undefined) => number = (value) =>
  (typeof value === 'string' ? value.length : 0)) {
  const entries = new Map<string, V | undefined>();
  let size = 0;
  const weight = (key: string, value: V | undefined) => key.length + weigh(value);
  return {
    has(key: string): boolean {
      if (!entries.has(key)) return false;
      const value = entries.get(key);
      entries.delete(key);
      entries.set(key, value);
      return true;
    },
    get: (key: string) => entries.get(key),
    set(key: string, value?: V): void {
      if (entries.has(key)) size -= weight(key, entries.get(key));
      entries.delete(key);
      entries.set(key, value);
      size += weight(key, value);
      for (const [oldest, kept] of entries) {
        if (size <= budget) break;
        entries.delete(oldest);
        size -= weight(oldest, kept);
      }
    },
  };
}
