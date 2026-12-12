// ------------------------------------------------------------------------------------------------
//                native.ts - Codex account quota wire values, recorded against 0.151.0 and 0.167.2
// ------------------------------------------------------------------------------------------------

import { z } from 'zod/v4';

const MAX_NATIVE_BYTES = 64 * 1_024;
const MAX_NATIVE_COLLECTION = 64;
const MAX_NATIVE_STRING = 512;
const MAX_NATIVE_DESCRIPTION = 4_000;
const NO_CONTROL_CHARACTERS = /^[^\u0000-\u001F\u007F-\u009F]*$/u;
const SAFE_INTEGER = z.number().finite().int().min(Number.MIN_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER);
const INT32 = z.number().finite().int().min(-2_147_483_648).max(2_147_483_647);
const BOUNDED_TEXT = z.string().max(MAX_NATIVE_STRING).regex(NO_CONTROL_CHARACTERS);
const NATIVE_ID = BOUNDED_TEXT.min(1);
/**
 * A field Codex always sends that no snapshot carries: the account id is host-owned identity
 * (ADR-0069), the upsell is a backend banner, and normalModelSlug is display metadata for a quota
 * alias, never the models a pool applies to. Any value keeps the read complete and reads as nothing.
 */
const UNCARRIED = z.unknown().optional().transform((): undefined => undefined);

const PLAN_TYPES = [
  'free', 'go', 'plus', 'pro', 'prolite', 'promax', 'team',
  'self_serve_business_prolite', 'self_serve_business_usage_based',
  'business', 'ent26', 'enterprise_cbp_automation',
  'enterprise_cbp_usage_based', 'enterprise', 'edu', 'edu_plus', 'edu_pro', 'sci', 'sci_plus',
  'unknown',
] as const;
const RATE_LIMIT_REACHED_TYPES = [
  'rate_limit_reached',
  'workspace_owner_credits_depleted',
  'workspace_member_credits_depleted',
  'workspace_owner_usage_limit_reached',
  'workspace_member_usage_limit_reached',
] as const;
const RESET_TYPES = ['codexRateLimits', 'unknown'] as const;
const RESET_CREDIT_STATUSES = ['available', 'redeeming', 'redeemed', 'unknown'] as const;

/**
 * The recorded shape, strict, and a tolerant one that strips fields a newer Codex adds and reads an
 * unrecognized enum value as unknown. A read that only the tolerant shape accepts is partial.
 */
function quotaSchemas(strict: boolean) {
  const object = <Shape extends z.ZodRawShape>(shape: Shape) => strict ? z.object(shape).strict() : z.object(shape);
  const known = <const Values extends readonly [string, ...string[]], Fallback>(values: Values, fallback: Fallback) => strict
    ? z.enum(values)
    : z.union([z.enum(values), BOUNDED_TEXT.transform((): Values[number] | Fallback => fallback)]);
  const WindowSchema = object({
    usedPercent: INT32,
    windowDurationMins: SAFE_INTEGER.nullable().default(null),
    resetsAt: SAFE_INTEGER.nullable().default(null),
  });
  const CreditsSchema = object({
    hasCredits: z.boolean(),
    unlimited: z.boolean(),
    balance: BOUNDED_TEXT.nullable().default(null),
  });
  const IndividualLimitSchema = object({
    limit: BOUNDED_TEXT,
    used: BOUNDED_TEXT,
    remainingPercent: INT32,
    resetsAt: SAFE_INTEGER,
  });
  const SnapshotSchema = object({
    limitId: NATIVE_ID.nullable().default(null),
    limitName: BOUNDED_TEXT.nullable().default(null),
    normalModelSlug: UNCARRIED,
    primary: WindowSchema.nullable().default(null),
    secondary: WindowSchema.nullable().default(null),
    credits: CreditsSchema.nullable().default(null),
    individualLimit: IndividualLimitSchema.nullable().default(null),
    spendControlReached: z.boolean().nullable().default(null),
    planType: known(PLAN_TYPES, 'unknown' as const).nullable().default(null),
    rateLimitReachedType: known(RATE_LIMIT_REACHED_TYPES, null).nullable().default(null),
  });
  const ResetCreditSchema = object({
    id: BOUNDED_TEXT,
    resetType: known(RESET_TYPES, 'unknown' as const),
    status: known(RESET_CREDIT_STATUSES, 'unknown' as const),
    grantedAt: SAFE_INTEGER,
    expiresAt: SAFE_INTEGER.nullable().optional(),
    title: BOUNDED_TEXT.nullable().optional(),
    description: z.string().max(MAX_NATIVE_DESCRIPTION).regex(NO_CONTROL_CHARACTERS).nullable().optional(),
  });
  const ResetCreditsSchema = object({
    availableCount: SAFE_INTEGER.min(0),
    credits: z.array(ResetCreditSchema).max(MAX_NATIVE_COLLECTION).nullable().optional(),
  });
  const PoolKeySchema = BOUNDED_TEXT
    .min(1)
    .refine((value) => value.trim() === value, 'pool keys cannot have surrounding whitespace')
    .refine((value) => !['__proto__', 'constructor', 'prototype'].includes(value), 'pool keys cannot be prototype names');
  const PoolMapSchema = z.record(PoolKeySchema, SnapshotSchema)
    .refine((value) => Object.keys(value).length <= MAX_NATIVE_COLLECTION, 'too many pool entries');
  return {
    WindowSchema,
    SnapshotSchema,
    ReadResponseSchema: object({
      rateLimits: SnapshotSchema,
      rateLimitsByLimitId: PoolMapSchema.nullable().optional(),
      rateLimitResetCredits: ResetCreditsSchema.nullable().optional(),
      ordinaryUsageAllowed: z.boolean().nullable().optional(),
      accountId: UNCARRIED,
      rateLimitUpsell: UNCARRIED,
    }),
    UpdatedNotificationSchema: object({ rateLimits: SnapshotSchema }),
  };
}

const RECORDED = quotaSchemas(true);
const TOLERANT = quotaSchemas(false);

export type CodexNativeRateLimitWindow = Readonly<z.infer<typeof TOLERANT.WindowSchema>>;
export type CodexNativeRateLimitSnapshot = Readonly<z.infer<typeof TOLERANT.SnapshotSchema>>;
export type CodexNativeRateLimitsReadResponse = Readonly<z.infer<typeof TOLERANT.ReadResponseSchema>> & { readonly partial: boolean };
export type CodexNativeRateLimitsUpdatedNotification = Readonly<z.infer<typeof TOLERANT.UpdatedNotificationSchema>>;

export class CodexAccountQuotaNativeError extends Error {
  constructor(message: string) {
    super(`Codex account quota payload is invalid: ${message}`);
    this.name = 'CodexAccountQuotaNativeError';
  }
}

function parseBounded<T>(recorded: z.ZodType, tolerant: z.ZodType<T>, input: unknown, label: string): { value: T; partial: boolean } {
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(input);
  } catch {
    throw new CodexAccountQuotaNativeError(`${label} is not JSON serializable.`);
  }
  if (serialized === undefined || Buffer.byteLength(serialized, 'utf8') > MAX_NATIVE_BYTES) {
    throw new CodexAccountQuotaNativeError(`${label} exceeds the bounded byte limit.`);
  }
  const result = tolerant.safeParse(input);
  if (!result.success) throw new CodexAccountQuotaNativeError(`${label} has an invalid shape.`);
  return { value: result.data, partial: !recorded.safeParse(input).success };
}

export function parseCodexRateLimitsReadResponse(input: unknown): CodexNativeRateLimitsReadResponse {
  const { value, partial } = parseBounded(RECORDED.ReadResponseSchema, TOLERANT.ReadResponseSchema, input, 'rateLimits/read response');
  return { ...value, partial };
}

export function parseCodexRateLimitsUpdatedNotification(input: unknown): CodexNativeRateLimitsUpdatedNotification {
  return parseBounded(RECORDED.UpdatedNotificationSchema, TOLERANT.UpdatedNotificationSchema, input, 'rateLimits/updated notification').value;
}
