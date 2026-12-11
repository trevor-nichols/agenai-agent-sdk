export type FieldPath = readonly (string | number)[];
export const PLANT_POSITIONS = ['start', 'middle', 'end'] as const;
export type PlantPosition = (typeof PLANT_POSITIONS)[number];

export function plantValue(field: unknown, value: string, position: PlantPosition): string {
  const native = String(field);
  const at = position === 'start' ? 0 : position === 'middle' ? Math.floor(native.length / 2) : native.length;
  return native.slice(0, at) + value + native.slice(at);
}

/** Every string field of a native message but its method, which names the message itself. */
export function stringFields(value: unknown, path: FieldPath = []): FieldPath[] {
  if (typeof value === 'string') return path.length === 1 && path[0] === 'method' ? [] : [path];
  if (Array.isArray(value)) return value.flatMap((entry, index) => stringFields(entry, [...path, index]));
  if (value !== null && typeof value === 'object') return Object.entries(value).flatMap(([key, entry]) => stringFields(entry, [...path, key]));
  return [];
}

/** A copy of `value` with the string at `path` replaced by what `change` makes of it. */
export function changedAt<T>(value: T, path: FieldPath, change: (field: unknown) => unknown): T {
  if (path.length === 0) return change(value) as T;
  const [head, ...rest] = path;
  if (Array.isArray(value)) return value.map((entry: unknown, index) => index === head ? changedAt(entry, rest, change) : entry) as T;
  const record = value as Record<string, unknown>;
  return { ...record, [head!]: changedAt(record[head!], rest, change) } as T;
}

/** Every text a value carries to the application, errors included (message, stack, fields and causes). */
export function carriedText(value: unknown, seen = new Set<unknown>()): string {
  if (typeof value === 'string') return value;
  if (value === null || typeof value !== 'object' || seen.has(value)) return '';
  seen.add(value);
  if (value instanceof Uint8Array) return Buffer.from(value).toString();
  if (Array.isArray(value)) return value.every((part) => typeof part === 'string')
    ? value.join('') : value.map((part) => carriedText(part, seen)).join('\n');
  const keys = value instanceof Error ? Object.getOwnPropertyNames(value) : Object.keys(value);
  return keys.map((key) => `${key}\n${carriedText((value as Record<string, unknown>)[key], seen)}`).join('\n');
}

/**
 * Streamed text as a reader assembles it: each stream's published deltas, and what the policy saw for each
 * field role, in order, so a credential published in pieces is found whole.
 */
function assembledStreams(values: readonly unknown[]): string[] {
  const streams = new Map<string, string>();
  const append = (key: string, text: string) => streams.set(key, `${streams.get(key) ?? ''}${text}`);
  values.forEach((value, index) => {
    const event = (value as { kind?: unknown; event?: { type?: unknown; payload?: Record<string, unknown> } }).event;
    if (event?.type === 'content.delta' && typeof event.payload?.delta === 'string') {
      append(`delta ${String(event.payload.itemId)} ${String(event.payload.streamKind)}`, event.payload.delta);
    }
    const role = (values[index + 1] as { field?: unknown } | undefined)?.field;
    if (typeof value === 'string' && typeof role === 'string') append(`policy ${role}`, value);
  });
  return [...streams.values()];
}

export function plantedIn(values: readonly unknown[], credentials: readonly string[]): readonly string[] {
  const texts = [carriedText(values), ...assembledStreams(values)];
  return credentials.filter((credential) => texts.some((text) => text.includes(credential)));
}
