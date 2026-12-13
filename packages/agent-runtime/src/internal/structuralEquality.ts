// ------------------------------------------------------------------------------------------------
//                structuralEquality.ts - Deep equality for parsed JSON-shaped values - Dependencies: none
// ------------------------------------------------------------------------------------------------

/** Strict deep equality for primitives, arrays and plain objects; any other object compares by identity. */
export function isStructurallyEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (left === null || right === null || typeof left !== "object" || typeof right !== "object") return false;
  const prototype = Object.getPrototypeOf(left);
  if (prototype !== Object.getPrototypeOf(right)) return false;
  if (Array.isArray(left)) {
    const other = right as readonly unknown[];
    return left.length === other.length && left.every((item, index) => isStructurallyEqual(item, other[index]));
  }
  if (prototype !== Object.prototype && prototype !== null) return false;
  const leftKeys = Object.keys(left);
  const rightRecord = right as Record<string, unknown>;
  return leftKeys.length === Object.keys(right).length
    && leftKeys.every((key) => Object.prototype.hasOwnProperty.call(right, key)
      && isStructurallyEqual((left as Record<string, unknown>)[key], rightRecord[key]));
}
