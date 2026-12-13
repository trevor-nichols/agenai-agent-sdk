// ------------------------------------------------------------------------------------------------
//                nativeRecords.ts - Narrow readers for what Claude Code writes, parsed - No dependencies
// ------------------------------------------------------------------------------------------------
// Its frames and its configuration files alike. Kept apart from the SDK's types (sdk/contracts.ts), so
// public declarations that name a record compile without the peer installed.

export type NativeRecord = Readonly<Record<string, unknown>>;

export function isNativeRecord(value: unknown): value is NativeRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function nativeRecord(value: unknown): NativeRecord {
  return isNativeRecord(value) ? value : {};
}

export function nativeString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

export function nativeArray(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : [];
}

export function nativeStrings(value: unknown): readonly string[] {
  return nativeArray(value).filter((entry): entry is string => typeof entry === 'string');
}

export function nativeCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}
