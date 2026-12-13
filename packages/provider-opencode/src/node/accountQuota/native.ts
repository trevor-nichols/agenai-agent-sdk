// ------------------------------------------------------------------------------------------------
//             native.ts - OpenCode Go 2.0.26 account quota wire values
// ------------------------------------------------------------------------------------------------

import { z } from 'zod/v4';

import { OPENCODE_QUOTA_STATUS } from '../tolerance.js';

export const OPENCODE_ACCOUNT_QUOTA_NATIVE_MAX_BYTES = 64 * 1_024;

const MAX_NATIVE_DEPTH = 8;
const MAX_NATIVE_COLLECTION = 64;
const MAX_NATIVE_NODES = 8_192;
const MAX_NATIVE_STRING = 512;
const NO_CONTROL_CHARACTERS = /^[^\u0000-\u001F\u007F-\u009F]*$/u;
const BOUNDED_TEXT = z.string().max(MAX_NATIVE_STRING).regex(NO_CONTROL_CHARACTERS);
const ISO_DATE_TIME = BOUNDED_TEXT.min(1).datetime({ offset: true });
/** OpenCode Go's window status, `ok` or `rate-limited`; any other is kept and makes the reading partial. */
const STATUS = BOUNDED_TEXT.min(1);
const PERCENT = z.number().finite().int().min(0).max(100);

const UsageWindowSchema = z.object({
  status: STATUS,
  percent: PERCENT,
  resetsAt: ISO_DATE_TIME,
}).catchall(z.unknown());

const UsageSchema = z.object({
  rolling: UsageWindowSchema.optional(),
  weekly: UsageWindowSchema.optional(),
  monthly: UsageWindowSchema.optional(),
}).catchall(z.unknown());

const UsageResponseSchema = z.object({
  usage: UsageSchema,
}).catchall(z.unknown());

export type OpenCodeNativeUsageStatus = z.infer<typeof STATUS>;

export type OpenCodeNativeUsageWindow = Readonly<{
  readonly status: OpenCodeNativeUsageStatus;
  readonly percent: number;
  readonly resetsAt: string;
}>;

export type OpenCodeNativeUsage = Readonly<{
  readonly rolling?: OpenCodeNativeUsageWindow;
  readonly weekly?: OpenCodeNativeUsageWindow;
  readonly monthly?: OpenCodeNativeUsageWindow;
}>;

export type OpenCodeNativeAccountQuotaUsage = Readonly<{
  readonly usage: OpenCodeNativeUsage;
}>;

export class OpenCodeAccountQuotaNativeError extends Error {
  constructor(message: string) {
    super(`OpenCode account quota payload is invalid: ${message}`);
    this.name = 'OpenCodeAccountQuotaNativeError';
  }
}

const UNMAPPED_FIELDS = new WeakSet<object>();
const PROTOTYPE_SENSITIVE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isPlainObject(value: object): boolean {
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function validateBoundedValue(input: unknown): void {
  const active = new WeakSet<object>();
  let nodes = 0;
  let stringBytes = 0;
  const pending: Array<
    | { readonly operation: 'enter'; readonly value: unknown; readonly depth: number }
    | { readonly operation: 'leave'; readonly value: object }
  > = [
    { operation: 'enter', value: input, depth: 0 },
  ];

  while (pending.length > 0) {
    const current = pending.pop();
    if (!current) break;
    if (current.operation === 'leave') {
      active.delete(current.value);
      continue;
    }
    nodes += 1;
    if (nodes > MAX_NATIVE_NODES) {
      throw new OpenCodeAccountQuotaNativeError('payload contains too many values.');
    }
    if (current.depth > MAX_NATIVE_DEPTH) {
      throw new OpenCodeAccountQuotaNativeError('payload exceeds the bounded nesting depth.');
    }

    const value = current.value;
    if (value === null) continue;
    if (typeof value === 'string') {
      stringBytes += Buffer.byteLength(value, 'utf8');
      if (stringBytes > OPENCODE_ACCOUNT_QUOTA_NATIVE_MAX_BYTES) {
        throw new OpenCodeAccountQuotaNativeError('payload exceeds the bounded byte limit.');
      }
      continue;
    }
    if (typeof value === 'boolean') continue;
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) {
        throw new OpenCodeAccountQuotaNativeError('payload contains a non-finite number.');
      }
      continue;
    }
    if (typeof value !== 'object') {
      throw new OpenCodeAccountQuotaNativeError('payload contains a non-JSON primitive.');
    }
    if (active.has(value)) {
      throw new OpenCodeAccountQuotaNativeError('payload contains a cycle.');
    }
    if (!isPlainObject(value) && !Array.isArray(value)) {
      throw new OpenCodeAccountQuotaNativeError('payload contains a non-JSON object.');
    }

    active.add(value);
    pending.push({ operation: 'leave', value });
    const keys = Reflect.ownKeys(value);
    if (Array.isArray(value)) {
      const lengthDescriptor = Object.getOwnPropertyDescriptor(value, 'length');
      if (
        !lengthDescriptor
        || !('value' in lengthDescriptor)
        || typeof lengthDescriptor.value !== 'number'
        || lengthDescriptor.value > MAX_NATIVE_COLLECTION
      ) {
        throw new OpenCodeAccountQuotaNativeError('payload contains an oversized array.');
      }
    }

    let collectionLength = 0;
    for (const key of keys) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (
        Array.isArray(value)
        && key === 'length'
        && descriptor
        && !descriptor.enumerable
        && 'value' in descriptor
      ) {
        continue;
      }
      if (!descriptor?.enumerable) {
        throw new OpenCodeAccountQuotaNativeError('payload contains a non-enumerable property.');
      }
      collectionLength += 1;
      if (collectionLength > MAX_NATIVE_COLLECTION) {
        throw new OpenCodeAccountQuotaNativeError('payload contains too many collection entries.');
      }
      if (typeof key !== 'string') {
        throw new OpenCodeAccountQuotaNativeError('payload contains a non-string property key.');
      }
      if (PROTOTYPE_SENSITIVE_KEYS.has(key)) {
        throw new OpenCodeAccountQuotaNativeError('payload contains a prototype-sensitive property key.');
      }
      if (!('value' in descriptor)) {
        throw new OpenCodeAccountQuotaNativeError('payload contains an accessor property.');
      }
      pending.push({ operation: 'enter', value: descriptor.value, depth: current.depth + 1 });
    }
  }
}

function boundedPayload(input: unknown): void {
  let serialized: string | undefined;
  try {
    validateBoundedValue(input);
  } catch (error) {
    if (error instanceof OpenCodeAccountQuotaNativeError) throw error;
    throw new OpenCodeAccountQuotaNativeError('payload cannot be inspected safely.');
  }
  try {
    serialized = JSON.stringify(input);
  } catch {
    throw new OpenCodeAccountQuotaNativeError('payload is not JSON serializable.');
  }
  if (
    serialized === undefined
    || Buffer.byteLength(serialized, 'utf8') > OPENCODE_ACCOUNT_QUOTA_NATIVE_MAX_BYTES
  ) {
    throw new OpenCodeAccountQuotaNativeError('payload exceeds the bounded byte limit.');
  }
}

function hasUnmappedFields(value: Readonly<Record<string, unknown>>, known: readonly string[]): boolean {
  return Object.keys(value).some((key) => !known.includes(key));
}

function mapWindow(value: z.infer<typeof UsageWindowSchema>): OpenCodeNativeUsageWindow {
  return Object.freeze({
    status: value.status,
    percent: value.percent,
    resetsAt: value.resetsAt,
  });
}

function mapUsage(value: z.infer<typeof UsageSchema>): {
  readonly usage: OpenCodeNativeUsage;
  readonly hasUnmappedFields: boolean;
} {
  let unmapped = hasUnmappedFields(value, ['rolling', 'weekly', 'monthly']);
  const usage: {
    rolling?: OpenCodeNativeUsageWindow;
    weekly?: OpenCodeNativeUsageWindow;
    monthly?: OpenCodeNativeUsageWindow;
  } = {};

  for (const key of ['rolling', 'weekly', 'monthly'] as const) {
    const nativeWindow = value[key];
    if (nativeWindow === undefined) continue;
    usage[key] = mapWindow(nativeWindow);
    unmapped = unmapped || hasUnmappedFields(nativeWindow, ['status', 'percent', 'resetsAt']) || !OPENCODE_QUOTA_STATUS.knows(nativeWindow.status);
  }

  return {
    usage: Object.freeze(usage),
    hasUnmappedFields: unmapped,
  };
}

export function parseOpenCodeAccountQuotaUsage(input: unknown): OpenCodeNativeAccountQuotaUsage {
  boundedPayload(input);
  const result = UsageResponseSchema.safeParse(input);
  if (!result.success) {
    throw new OpenCodeAccountQuotaNativeError('usage response has an unsupported shape.');
  }

  const mapped = mapUsage(result.data.usage);
  const response = Object.freeze({ usage: mapped.usage });
  if (
    hasUnmappedFields(result.data, ['usage'])
    || mapped.hasUnmappedFields
  ) {
    UNMAPPED_FIELDS.add(response);
  }
  return response;
}

export function hasOpenCodeAccountQuotaUnmappedFields(
  value: OpenCodeNativeAccountQuotaUsage,
): boolean {
  return UNMAPPED_FIELDS.has(value);
}
