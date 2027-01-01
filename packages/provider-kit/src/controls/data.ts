// ------------------------------------------------------------------------------------------------
//                data.ts - Immutable, bounded snapshots for native controls - Protocol and runtime limits
// ------------------------------------------------------------------------------------------------

import {
  AGENT_CONFIGURATION_DEPENDENT_OPTIONS_MAX_LENGTH,
  AGENT_PROTOCOL_COLLECTION_MAX_LENGTH,
  AGENT_PROTOCOL_JSON_DEPTH_LIMIT,
  AGENT_PROTOCOL_JSON_KEY_MAX_LENGTH,
  agentProtocolSerializedJsonBytes,
} from '@agen-ai/agent-protocol';
import { AGENT_PROVIDER_EVIDENCE_BYTES_LIMIT } from '@agen-ai/agent-runtime';

/** Fixed budget shared by discovery and the configuration catalog derived from it. */
export const CONTROL_MENU_BYTES = 1024 * 1024;

// Match the runtime's evidence depth. A catalog with nested dependent options needs the full protocol depth.
const EVIDENCE_DEPTH = 8;
const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function dataProperty(value: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) {
    throw new TypeError('Control data requires enumerable data properties.');
  }
  return descriptor.value;
}

/** Charge each occurrence as we copy. Shared subtrees use their full serialized size each time. */
export function snapshotControlData<T>(value: T, maxBytes: number = AGENT_PROVIDER_EVIDENCE_BYTES_LIMIT): T {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new RangeError('Invalid control data byte limit.');
  const large = maxBytes > AGENT_PROVIDER_EVIDENCE_BYTES_LIMIT;
  const maxDepth = large ? AGENT_PROTOCOL_JSON_DEPTH_LIMIT : EVIDENCE_DEPTH;
  const maxCollection = large ? AGENT_CONFIGURATION_DEPENDENT_OPTIONS_MAX_LENGTH : AGENT_PROTOCOL_COLLECTION_MAX_LENGTH;
  const ancestors = new Set<object>();
  let remaining = maxBytes;
  function charge(bytes: number) {
    remaining -= bytes;
    if (remaining < 0) throw new RangeError('Control data exceeds the byte limit.');
  }

  function copy(input: unknown, depth: number): unknown {
    if (depth > maxDepth) throw new RangeError('Control data exceeds the depth limit.');
    if (input === null || typeof input === 'boolean' || typeof input === 'string' || typeof input === 'number') {
      if (typeof input === 'number' && !Number.isFinite(input)) throw new TypeError('Control numbers must be finite.');
      // Avoid encoding an arbitrarily large string when the code units alone exceed the remaining bytes.
      if (typeof input === 'string' && input.length > remaining) throw new RangeError('Control data exceeds the byte limit.');
      charge(agentProtocolSerializedJsonBytes(input));
      return input;
    }
    if (typeof input !== 'object' || ancestors.has(input)) throw new TypeError('Expected acyclic control data.');
    ancestors.add(input);
    const prototype = Object.getPrototypeOf(input);
    const array = Array.isArray(input);
    if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) {
      throw new TypeError('Expected ordinary control data records and arrays.');
    }
    const keys = Reflect.ownKeys(input);
    const count = array ? keys.length - 1 : keys.length;
    if (count > maxCollection) throw new RangeError('Control collection is too large.');
    charge(2 + Math.max(0, count - 1)); // Brackets or braces plus separating commas.
    if (array) {
      if (Object.getOwnPropertyDescriptor(input, 'length')?.value !== count) {
        throw new TypeError('Expected a dense control data array without extra properties.');
      }
      const result = Array.from({ length: count }, (_, i) => copy(dataProperty(input, String(i)), depth + 1));
      ancestors.delete(input);
      return Object.freeze(result);
    }

    const result: Record<string, unknown> = Object.create(prototype);
    for (const key of keys) {
      if (typeof key !== 'string' || !key || key.length > AGENT_PROTOCOL_JSON_KEY_MAX_LENGTH || RESERVED_KEYS.has(key)) {
        throw new TypeError('Invalid control data key.');
      }
      charge(agentProtocolSerializedJsonBytes(key) + 1); // Quoted key and colon.
      result[key] = copy(dataProperty(input, key), depth + 1);
    }
    ancestors.delete(input);
    return Object.freeze(result);
  }

  // All admitted keys and primitive values were copied verbatim, with no normalization or truncation.
  return copy(value, 0) as T;
}
