// ------------------------------------------------------------------------------------------------
//                receiptData.ts - Safe portable values on the control data boundary
// ------------------------------------------------------------------------------------------------

import { agentProtocolSerializedJsonBytes, type AgentJsonValue } from '@agen-ai/agent-protocol';

import { containsHostSensitiveMaterial, isHostSensitiveMaterialKey } from '../display/sensitiveMaterial.js';
import { snapshotControlData } from './data.js';

const privateKey = /^(?:argv|env|environment|prompt|reply|response|cwd|path|settings|callback|instructions|raw)$/iu;
const counter = /^(?:(?:max|input|output|cached|reasoning|total|inputCached|maxOutput)_?tokens|tokenCount)$/iu;
const identifier = /^[\p{L}\p{N}_][\p{L}\p{N}_.:+-]*$/u;

export function invalid(): never {
  throw new TypeError('Invalid native control receipt.');
}

export function check(value: unknown): asserts value {
  if (!value) invalid();
}

export function record(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) invalid();
  return value as Record<string, unknown>;
}

export function id(value: unknown): string {
  check(typeof value === 'string' && value.length <= 128 && identifier.test(value)
    && agentProtocolSerializedJsonBytes(value) <= 130 && !containsHostSensitiveMaterial(value));
  return value;
}

export function oneOf<const T extends readonly string[]>(value: unknown, values: T): T[number] {
  return values.find((candidate) => candidate === value) ?? invalid();
}

/** Only called on detached, finite JSON trees. Object property order has no semantic meaning. */
export function equal(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (typeof left !== 'object' || left === null || typeof right !== 'object' || right === null) return false;
  if (Array.isArray(left)) {
    return Array.isArray(right) && left.length === right.length && left.every((item, i) => equal(item, right[i]));
  }
  if (Array.isArray(right)) return false;
  const other = record(right);
  const entries = Object.entries(left);
  return entries.length === Object.keys(other).length
    && entries.every(([key, value]) => Object.hasOwn(other, key) && equal(value, other[key]));
}

function checkPortable(value: unknown, depth: number): asserts value is AgentJsonValue {
  if (depth > 8) throw new RangeError();
  if (typeof value === 'string') {
    if (value.length > 1024) throw new RangeError();
    check(value.isWellFormed() && !/\p{Cc}/u.test(value) && !containsHostSensitiveMaterial(value)
      && !/(?:^|\s)(?:[a-z]:[\\/]|[.~]*\/|--\w)|\\|:\/\/|\S@\S/iu.test(value));
  } else if (value !== null && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      check(key.length <= 128 && identifier.test(key) && !privateKey.test(key)
        && (!isHostSensitiveMaterialKey(key) || counter.test(key)
          || (key === 'budgetTokens' && typeof item === 'number' && Number.isSafeInteger(item) && item >= 0))
        && !containsHostSensitiveMaterial(key));
      checkPortable(item, depth + 1);
    }
  } else {
    check(value === null || typeof value === 'boolean' || (typeof value === 'number' && !Object.is(value, -0)));
  }
}

/** The shared reader enforces dense arrays, own data keys, acyclicity and the full UTF-8 budget. */
export function detached(input: unknown, depth = 0): AgentJsonValue {
  const result = snapshotControlData(input);
  checkPortable(result, depth);
  return result;
}
