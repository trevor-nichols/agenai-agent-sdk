// ------------------------------------------------------------------------------------------------
//                runSelectionFields.ts - Lossless field copies for native observations and wire data
// ------------------------------------------------------------------------------------------------

import { agentProtocolSerializedJsonBytes } from '@agen-ai/agent-protocol';
import { AGENT_PROVIDER_EVIDENCE_BYTES_LIMIT } from '@agen-ai/agent-runtime';

export type CursorSelectionModel = Readonly<{
  id: string;
  params?: readonly Readonly<{ id: string; value: string }>[];
  maxMode?: boolean;
}>;

// The runtime bounds collections at 100. The only variable-size collection here is params.
const parameterLimit = 100;
export const selectionLimit = new RangeError('Cursor selection exceeds the evidence limit.');
export const selectionProtected = new TypeError('Cursor selection includes a protected field.');

function invalid(): never {
  throw new TypeError('Invalid Cursor selection field.');
}

function dataProperty(input: object, key: PropertyKey): unknown {
  const field = Object.getOwnPropertyDescriptor(input, key);
  if (!field?.enumerable || !('value' in field)) invalid();
  return field.value;
}

// Wire records and native model selections are plain data. Never invoke accessors,
// toJSON or iterators supplied by an evidence producer.
export function selectionFields(value: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (typeof value !== 'object' || !value || Array.isArray(value)) invalid();
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== null && prototype !== Object.prototype) invalid();
  const fields: Record<string, unknown> = Object.create(null);
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string' || !allowed.includes(key)) invalid();
    fields[key] = dataProperty(value, key);
  }
  return fields;
}

// Reserve keys, delimiters and commas before copying strings. The string charge
// includes its quotes, so exclude those placeholders from each structural charge.
const emptyStringBytes = agentProtocolSerializedJsonBytes('');
const pairStructureBytes = agentProtocolSerializedJsonBytes({ id: '', value: '' }) - 2 * emptyStringBytes;

export function selectionReader() {
  let remaining = AGENT_PROVIDER_EVIDENCE_BYTES_LIMIT;
  function charge(bytes: number) {
    remaining -= bytes;
    if (remaining < 0) throw selectionLimit;
  }

  function text(value: unknown): string {
    if (typeof value !== 'string' || !value) invalid();
    if (value.length > remaining) throw selectionLimit;
    if (value.includes('[REDACTED]')) throw selectionProtected;
    if (value.trim() !== value || /[\u0000-\u001F\u007F-\u009F]/u.test(value) || !value.isWellFormed()) invalid();
    charge(agentProtocolSerializedJsonBytes(value));
    return value;
  }

  function parameters(value: unknown): NonNullable<CursorSelectionModel['params']> {
    if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) invalid();
    const count = value.length;
    if (!Number.isSafeInteger(count) || count < 0) invalid();
    if (count > parameterLimit) throw selectionLimit;
    charge(count * pairStructureBytes + Math.max(0, count - 1));
    if (Reflect.ownKeys(value).length !== count + 1) invalid();
    const pairs = [];
    const ids = new Set<string>();
    for (let index = 0; index < count; index++) {
      const pair = selectionFields(dataProperty(value, index), ['id', 'value']);
      const id = text(pair.id);
      if (ids.has(id)) invalid();
      ids.add(id);
      pairs.push(Object.freeze({ id, value: text(pair.value) }));
    }
    return Object.freeze(pairs);
  }

  function model(value: unknown, source: 'native' | 'wire'): CursorSelectionModel {
    const fields = selectionFields(value, ['id', 'params', 'maxMode']);
    // Optional properties can be explicitly undefined on an SDK value, never in JSON.
    const present = (name: string) => source === 'wire' ? Object.hasOwn(fields, name) : fields[name] !== undefined;
    const maxMode = fields.maxMode;
    if (present('maxMode') && typeof maxMode !== 'boolean') invalid();
    const hasParams = present('params');
    charge(agentProtocolSerializedJsonBytes({ id: '', ...(hasParams ? { params: [] } : {}), maxMode }) - emptyStringBytes);
    const id = text(fields.id);
    const params = hasParams ? parameters(fields.params) : undefined;
    return Object.freeze({ id, ...(params === undefined ? {} : { params }),
      ...(typeof maxMode === 'boolean' ? { maxMode } : {}) });
  }
  return { text, model };
}
