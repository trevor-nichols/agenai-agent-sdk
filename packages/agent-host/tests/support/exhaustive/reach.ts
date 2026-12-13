// ------------------------------------------------------------------------------------------------
//                reach.ts - The provider and store operations an enumerated world dispatched, for the coverage test
// ------------------------------------------------------------------------------------------------

/** `@finish`: the world's own finishing calls begin, and nothing after it answers for an enumerated event. */
export const FINISH = "@finish";

let sink: ((operation: string) => void) | undefined;

/** Each scripted harness, store and instance reports an operation as it is dispatched, as `DeclaringType.member`. */
export const reached = (operation: string) => sink?.(operation);

/** Receives every operation reported from now on; `undefined` stops observing. */
export const observeReach = (next: ((operation: string) => void) | undefined) => { sink = next; };
