// ------------------------------------------------------------------------------------------------
//                owedWork.ts - A cleanup's return at its deadline names the writes it still owes (item 7) - Dependencies: none
// ------------------------------------------------------------------------------------------------

/**
 * `failure`, a close's or disposal's return at its deadline, naming the operations of the writes still owed (`owed`):
 * work owed, which a later close or disposal settles, never a failure of OpenCode's. Operation names alone, so nothing
 * it names can hold a credential.
 */
export function openCodeOwed<T>(failure: T, operations: readonly string[]): T {
  if (!(failure instanceof Error) || operations.length === 0 || Object.hasOwn(failure, 'owed')) return failure;
  Object.defineProperty(failure, 'owed', { value: Object.freeze([...new Set(operations)].sort()), enumerable: true });
  return failure;
}
