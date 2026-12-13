// ------------------------------------------------------------------------------------------------
//                native.ts - Grok Build billing response boundary
// ------------------------------------------------------------------------------------------------

import { z } from 'zod/v4';

export const GROK_BUILD_ACCOUNT_QUOTA_NATIVE_MAX_BYTES = 64 * 1_024;

const MAX_NATIVE_STRING = 512;
const NO_CONTROL_CHARACTERS = /^[^\u0000-\u001F\u007F-\u009F]*$/u;
const SAFE_INTEGER = z.number().finite().int()
  .min(Number.MIN_SAFE_INTEGER)
  .max(Number.MAX_SAFE_INTEGER);
const PERCENTAGE = z.number().finite();
const BOUNDED_TEXT = z.string().max(MAX_NATIVE_STRING).regex(NO_CONTROL_CHARACTERS);
const ISO_DATE_TIME = BOUNDED_TEXT.min(1).datetime({ offset: true });

const CentSchema = z.object({
  // A proto3 zero scalar is omitted and arrives as `{}`.  The value is kept
  // only inside this native boundary; the denomination is not
  // qualified, so the normalizer never emits it as money.
  val: SAFE_INTEGER.optional(),
});

const CurrentPeriodSchema = z.object({
  type: BOUNDED_TEXT.nullable().optional(),
  start: ISO_DATE_TIME.nullable().optional(),
  end: ISO_DATE_TIME.nullable().optional(),
});

const BillingConfigSchema = z.object({
  creditUsagePercent: PERCENTAGE.nullable().optional(),
  currentPeriod: CurrentPeriodSchema.nullable().optional(),
  isUnifiedBillingUser: z.boolean().nullable().optional(),
  monthlyLimit: CentSchema.nullable().optional(),
  used: CentSchema.nullable().optional(),
  billingPeriodStart: ISO_DATE_TIME.nullable().optional(),
  billingPeriodEnd: ISO_DATE_TIME.nullable().optional(),
  onDemandCap: CentSchema.nullable().optional(),
  onDemandUsed: CentSchema.nullable().optional(),
  prepaidBalance: CentSchema.nullable().optional(),
});

const BillingResponseSchema = z.object({
  config: BillingConfigSchema.nullable().optional(),
  // Snake and camel spellings are both observed; they remain non-authoritative
  // display data and are never copied into the public snapshot.
  subscription_tier: BOUNDED_TEXT.nullable().optional(),
});

export type GrokBuildNativeBillingResponse = z.infer<typeof BillingResponseSchema>;
export type GrokBuildNativeBillingConfig = NonNullable<GrokBuildNativeBillingResponse['config']>;

export class GrokBuildAccountQuotaNativeError extends Error {
  constructor(message: string) {
    super(`Grok Build account quota payload is invalid: ${message}`);
    this.name = 'GrokBuildAccountQuotaNativeError';
  }
}

function boundedPayload(input: unknown): void {
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(input);
  } catch {
    throw new GrokBuildAccountQuotaNativeError('payload is not JSON serializable.');
  }
  if (
    serialized === undefined
    || Buffer.byteLength(serialized, 'utf8') > GROK_BUILD_ACCOUNT_QUOTA_NATIVE_MAX_BYTES
  ) {
    throw new GrokBuildAccountQuotaNativeError('payload exceeds the bounded byte limit.');
  }
}

// Zod strips additive native fields at every level. Only the qualified core
// reaches the mapper; raw tier strings and cents remain private and are omitted.
export function parseGrokBuildAccountQuotaBilling(
  input: unknown,
): GrokBuildNativeBillingResponse {
  boundedPayload(input);
  const result = BillingResponseSchema.safeParse(input);
  if (!result.success) {
    throw new GrokBuildAccountQuotaNativeError('billing response has an unsupported shape.');
  }
  return result.data;
}
