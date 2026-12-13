// ------------------------------------------------------------------------------------------------
//                boundedCanonicalJson.ts - Shared provider contracts
// ------------------------------------------------------------------------------------------------

type CanonicalObject = Record<string, unknown>;

interface CanonicalContext {
  readonly ancestors: Set<object>;
  readonly maximumDepth: number;
}

function isPlainObject(value: object): value is CanonicalObject {
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function compareObjectKeys(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function rejectNonDataProperty(key: PropertyKey): never {
  throw new TypeError(
    `bounded JSON contains a non-enumerable, accessor, or symbol property: ${String(key)}`,
  );
}

function objectEntries(value: CanonicalObject): readonly (readonly [string, unknown])[] {
  const entries: [string, unknown][] = [];

  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string') rejectNonDataProperty(key);

    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (
      descriptor === undefined
      || !descriptor.enumerable
      || !Object.prototype.hasOwnProperty.call(descriptor, 'value')
    ) {
      rejectNonDataProperty(key);
    }

    entries.push([key, descriptor.value]);
  }

  entries.sort(([left], [right]) => compareObjectKeys(left, right));
  return entries;
}

function isCanonicalArrayIndex(key: string): boolean {
  const index = Number(key);
  return Number.isSafeInteger(index)
    && index >= 0
    && index < 4_294_967_295
    && String(index) === key;
}

function arrayEntries(value: readonly unknown[]): readonly unknown[] {
  if (Object.getPrototypeOf(value) !== Array.prototype) {
    throw new TypeError('bounded JSON arrays must use the ordinary Array prototype');
  }

  const keys = Reflect.ownKeys(value);
  const values = new Array<unknown>(value.length);
  let valueCount = 0;

  for (const key of keys) {
    if (key === 'length') continue;
    if (typeof key !== 'string' || !isCanonicalArrayIndex(key)) {
      rejectNonDataProperty(key);
    }

    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (
      descriptor === undefined
      || !descriptor.enumerable
      || !Object.prototype.hasOwnProperty.call(descriptor, 'value')
    ) {
      rejectNonDataProperty(key);
    }

    const index = Number(key);
    if (index >= value.length) {
      throw new TypeError('bounded JSON arrays cannot contain out-of-range properties');
    }
    values[index] = descriptor.value;
    valueCount += 1;
  }

  if (valueCount !== value.length) {
    throw new TypeError('bounded JSON arrays cannot contain holes');
  }

  return values;
}

function serializeCanonicalValue(
  value: unknown,
  depth: number,
  context: CanonicalContext,
): string {
  if (depth > context.maximumDepth) {
    throw new RangeError(
      `bounded JSON exceeds maximum depth of ${context.maximumDepth}`,
    );
  }

  if (value === null) return 'null';

  switch (typeof value) {
    case 'string':
      return JSON.stringify(value);
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number': {
      if (!Number.isFinite(value)) {
        throw new TypeError('bounded JSON numbers must be finite');
      }
      return JSON.stringify(value);
    }
    case 'object':
      break;
    default:
      throw new TypeError(`bounded JSON does not admit ${typeof value}`);
  }

  if (context.ancestors.has(value)) {
    throw new TypeError('bounded JSON contains a cycle');
  }
  context.ancestors.add(value);

  try {
    if (Array.isArray(value)) {
      const entries = arrayEntries(value);
      return `[${entries
        .map((entry) => serializeCanonicalValue(entry, depth + 1, context))
        .join(',')}]`;
    }

    if (!isPlainObject(value)) {
      throw new TypeError('bounded JSON admits only plain objects and arrays');
    }

    const entries = objectEntries(value);
    return `{${entries
      .map(([key, entry]) => (
        `${JSON.stringify(key)}:${serializeCanonicalValue(entry, depth + 1, context)}`
      ))
      .join(',')}}`;
  } finally {
    context.ancestors.delete(value);
  }
}

/**
 * Serialize an admitted JSON value with stable object-key ordering.
 *
 * The function deliberately validates values instead of relying on
 * JSON.stringify's lossy treatment of undefined, non-finite numbers,
 * accessors, unsupported objects, and cycles.
 */
export function serializeBoundedCanonicalJson(value: unknown, options: {
  readonly maximumBytes: number;
  readonly maximumDepth: number;
}): string {
  if (!Number.isSafeInteger(options.maximumBytes) || options.maximumBytes < 1
    || !Number.isSafeInteger(options.maximumDepth) || options.maximumDepth < 1) {
    throw new TypeError('Invalid bounded JSON limits.');
  }
  const serialized = serializeCanonicalValue(value, 0, {
    ancestors: new Set(), maximumDepth: options.maximumDepth,
  });
  if (Buffer.byteLength(serialized, 'utf8') > options.maximumBytes) {
    throw new RangeError(`bounded JSON exceeds maximum UTF-8 size of ${options.maximumBytes} bytes`);
  }
  return serialized;
}
