// ------------------------------------------------------------------------------------------------
//                tolerance.ts - Values and members OpenCode does not send yet (D36) - Node test support
// ------------------------------------------------------------------------------------------------

export type Json = Record<string, unknown>;

/** A value at an enum or discriminator position that no OpenCode release sends. */
export const FUTURE_VALUE = 'future_value';
/** An unknown value standing for one OpenCode sent, so values that differed still differ (a todo list's statuses, say). */
export const future = (original: unknown): string => `${FUTURE_VALUE}_${String(original)}`;
/** A field no OpenCode object carries. */
export const FUTURE_FIELD = 'opencodeFutureField';

export const record = (value: unknown): Json | undefined => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Json : undefined;
export const records = (value: unknown): Json[] => (Array.isArray(value) ? value as unknown[] : []).map(record)
  .filter((entry): entry is Json => entry !== undefined);

/** Every plain object in a JSON value, arrays included, outermost first. */
export function objectsIn(value: unknown, into: Json[] = []): Json[] {
  if (Array.isArray(value)) for (const entry of value) objectsIn(entry, into);
  else if (record(value)) {
    into.push(value as Json);
    for (const entry of Object.values(value as Json)) objectsIn(entry, into);
  }
  return into;
}

export const copy = <T>(value: T): T => structuredClone(value);

/** The kind beside `type` in its family that OpenCode does not send: `session.tool.success` becomes `session.tool.future`. */
export const siblingKind = (type: string): string => type.replace(/\.[^.]+$/u, '.future');
