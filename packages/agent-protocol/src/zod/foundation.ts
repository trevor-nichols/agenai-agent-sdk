// ------------------------------------------------------------------------------------------------
//                foundation.ts - Protocol primitive schemas - Dependencies: plain types, Zod 4
// ------------------------------------------------------------------------------------------------

import { z } from 'zod/v4';

import {
  AGENT_PROTOCOL_CODE_MAX_LENGTH,
  AGENT_PROTOCOL_COLLECTION_MAX_LENGTH,
  AGENT_PROTOCOL_ID_MAX_LENGTH,
  AGENT_PROTOCOL_JSON_BYTES_LIMIT,
  AGENT_PROTOCOL_JSON_DEPTH_LIMIT,
  AGENT_PROTOCOL_JSON_KEY_MAX_LENGTH,
  AGENT_PROTOCOL_PROVIDER_KEY_MAX_LENGTH,
  AGENT_PROTOCOL_PROVIDER_REFERENCE_MAX_LENGTH,
  AGENT_PROTOCOL_TEXT_MAX_LENGTH,
  agentProtocolSerializedJsonBytes,
  type AgentArtifactId,
  type AgentApprovalOptionId,
  type AgentCollaborationId,
  type AgentConfigurationRevisionId,
  type AgentInstanceId,
  type AgentIntegrationId,
  type AgentIntegrationResourceId,
  type AgentIntegrationServerId,
  type AgentIntegrationToolId,
  type AgentIsoDateTime,
  type AgentItemId,
  type AgentJsonValue,
  type AgentManagedContentId,
  type AgentEnvironmentId,
  type AgentEffectiveContentId,
  type AgentCommandId,
  type AgentExtensionId,
  type AgentOperationId,
  type AgentOperationInvocationId,
  type AgentProviderConversationId,
  type AgentProviderHistoryAnchor,
  type AgentProviderItemRef,
  type AgentProviderKey,
  type AgentProviderRefs,
  type AgentProviderRequestRef,
  type AgentProviderTurnRef,
  type AgentRequestFieldId,
  type AgentRequestId,
  type AgentSessionId,
  type AgentGeneratedResourceId,
  type AgentTurnId,
  type AgentUsageObservationId,
  type AgentUsagePopulationId,
  type AgentUsageScopeId,
  type AgentUsageViewId,
} from '../foundation/types.js';
import { AGENT_TOKEN_USAGE_LIMITS } from '../usage/types.js';

// ------------------------------------------------------------------------------------------------
//                Canonical Strings and IDs
// ------------------------------------------------------------------------------------------------

const CANONICAL_OPAQUE_STRING_PATTERN =
  /^(?![\s\S]*[\u0000-\u001F\u007F-\u009F])\S(?:[\s\S]*\S)?$/u;
const CANONICAL_NON_BLANK_STRING_PATTERN = /^(?:\S|\S[\s\S]*\S)$/u;

export function createAgentCanonicalOpaqueStringSchema(
  maxLength: number,
  message: string,
): z.ZodString {
  return z
    .string()
    .min(1)
    .max(maxLength)
    .regex(CANONICAL_OPAQUE_STRING_PATTERN, message);
}

export const AgentCanonicalIdValueSchema = createAgentCanonicalOpaqueStringSchema(
  AGENT_PROTOCOL_ID_MAX_LENGTH,
  'Opaque IDs must be canonical and contain no control or surrounding whitespace.',
);

export function createAgentCanonicalNonBlankStringSchema(
  maxLength: number,
): z.ZodString {
  return z.string().min(1).max(maxLength).regex(
    CANONICAL_NON_BLANK_STRING_PATTERN,
    'Canonical text must contain non-whitespace content and no surrounding whitespace.',
  );
}

export const AgentCanonicalNonBlankTextSchema =
  createAgentCanonicalNonBlankStringSchema(AGENT_PROTOCOL_TEXT_MAX_LENGTH);

export const AgentCanonicalCodeSchema =
  createAgentCanonicalNonBlankStringSchema(AGENT_PROTOCOL_CODE_MAX_LENGTH);

const ProviderReferenceSchema = createAgentCanonicalOpaqueStringSchema(
  AGENT_PROTOCOL_PROVIDER_REFERENCE_MAX_LENGTH,
  'Provider references must be canonical and contain no control or surrounding whitespace.',
);

function opaqueStringSchema<T>(schema: z.ZodString): z.ZodType<T> {
  // Branded IDs are ordinary strings on the wire. This type-only assertion
  // gives successful parses nominal identities without transforming JSON.
  return schema as unknown as z.ZodType<T>;
}

export const AgentInstanceIdSchema =
  opaqueStringSchema<AgentInstanceId>(AgentCanonicalIdValueSchema);
export const AgentSessionIdSchema =
  opaqueStringSchema<AgentSessionId>(AgentCanonicalIdValueSchema);
export const AgentTurnIdSchema =
  opaqueStringSchema<AgentTurnId>(AgentCanonicalIdValueSchema);
export const AgentItemIdSchema =
  opaqueStringSchema<AgentItemId>(AgentCanonicalIdValueSchema);
export const AgentRequestIdSchema =
  opaqueStringSchema<AgentRequestId>(AgentCanonicalIdValueSchema);
export const AgentApprovalOptionIdSchema =
  opaqueStringSchema<AgentApprovalOptionId>(AgentCanonicalIdValueSchema);
export const AgentRequestFieldIdSchema =
  opaqueStringSchema<AgentRequestFieldId>(AgentCanonicalIdValueSchema);
export const AgentArtifactIdSchema =
  opaqueStringSchema<AgentArtifactId>(AgentCanonicalIdValueSchema);
export const AgentOperationIdSchema =
  opaqueStringSchema<AgentOperationId>(AgentCanonicalIdValueSchema);
export const AgentOperationInvocationIdSchema =
  opaqueStringSchema<AgentOperationInvocationId>(AgentCanonicalIdValueSchema);
export const AgentManagedContentIdSchema =
  opaqueStringSchema<AgentManagedContentId>(AgentCanonicalIdValueSchema);
export const AgentEnvironmentIdSchema =
  opaqueStringSchema<AgentEnvironmentId>(AgentCanonicalIdValueSchema);
export const AgentEffectiveContentIdSchema =
  opaqueStringSchema<AgentEffectiveContentId>(AgentCanonicalIdValueSchema);
export const AgentCommandIdSchema =
  opaqueStringSchema<AgentCommandId>(AgentCanonicalIdValueSchema);
export const AgentExtensionIdSchema =
  opaqueStringSchema<AgentExtensionId>(AgentCanonicalIdValueSchema);

export const AgentIntegrationIdSchema =
  opaqueStringSchema<AgentIntegrationId>(AgentCanonicalIdValueSchema);
export const AgentIntegrationServerIdSchema =
  opaqueStringSchema<AgentIntegrationServerId>(AgentCanonicalIdValueSchema);
export const AgentIntegrationToolIdSchema =
  opaqueStringSchema<AgentIntegrationToolId>(AgentCanonicalIdValueSchema);
export const AgentIntegrationResourceIdSchema =
  opaqueStringSchema<AgentIntegrationResourceId>(AgentCanonicalIdValueSchema);
export const AgentCollaborationIdSchema =
  opaqueStringSchema<AgentCollaborationId>(AgentCanonicalIdValueSchema);
export const AgentGeneratedResourceIdSchema =
  opaqueStringSchema<AgentGeneratedResourceId>(AgentCanonicalIdValueSchema);
export const AgentConfigurationRevisionIdSchema =
  opaqueStringSchema<AgentConfigurationRevisionId>(AgentCanonicalIdValueSchema);
export const AgentProviderConversationIdSchema =
  opaqueStringSchema<AgentProviderConversationId>(ProviderReferenceSchema);
export const AgentProviderHistoryAnchorSchema =
  opaqueStringSchema<AgentProviderHistoryAnchor>(ProviderReferenceSchema);
export const AgentProviderTurnRefSchema =
  opaqueStringSchema<AgentProviderTurnRef>(ProviderReferenceSchema);
export const AgentProviderItemRefSchema =
  opaqueStringSchema<AgentProviderItemRef>(ProviderReferenceSchema);
export const AgentProviderRequestRefSchema =
  opaqueStringSchema<AgentProviderRequestRef>(ProviderReferenceSchema);

export const AgentUsageIdentifierValueSchema = createAgentCanonicalOpaqueStringSchema(
  AGENT_TOKEN_USAGE_LIMITS.identifierLength,
  'Usage identities must be canonical and contain no control or surrounding whitespace.',
);
export const AgentUsageObservationIdSchema =
  opaqueStringSchema<AgentUsageObservationId>(AgentUsageIdentifierValueSchema);
export const AgentUsageViewIdSchema =
  opaqueStringSchema<AgentUsageViewId>(AgentUsageIdentifierValueSchema);
export const AgentUsageScopeIdSchema =
  opaqueStringSchema<AgentUsageScopeId>(AgentUsageIdentifierValueSchema);
export const AgentUsagePopulationIdSchema =
  opaqueStringSchema<AgentUsagePopulationId>(AgentUsageIdentifierValueSchema);

export const AgentProviderKeySchema = opaqueStringSchema<AgentProviderKey>(
  z
    .string()
    .min(1)
    .max(AGENT_PROTOCOL_PROVIDER_KEY_MAX_LENGTH)
    .regex(/^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/u),
);

export const AgentIsoDateTimeSchema = opaqueStringSchema<AgentIsoDateTime>(
  z.string().datetime({ offset: true }),
);

const AGENT_JSON_OBJECT_KEY_PATTERN =
  /^(?!(?:__proto__|constructor|prototype)$)/u;

export const AgentJsonObjectKeySchema = z
  .string()
  .min(1)
  .max(AGENT_PROTOCOL_JSON_KEY_MAX_LENGTH)
  .regex(
    AGENT_JSON_OBJECT_KEY_PATTERN,
    'JSON object keys must not use prototype-sensitive names.',
  );

// ------------------------------------------------------------------------------------------------
//                Bounded JSON Values
// ------------------------------------------------------------------------------------------------

interface ProtocolInputPreflightOptions {
  readonly maxDepth?: number;
  readonly maxNodes?: number;
  readonly maxCollectionLength?: number;
  readonly collectionLengthAt?: (depth: number, key: PropertyKey | undefined) => number | undefined;
  readonly requireJsonData?: boolean;
}

function passesProtocolInputPreflight(
  input: unknown,
  options: ProtocolInputPreflightOptions,
): boolean {
  const activeObjects = new WeakSet<object>();
  const pending: Array<
    | { readonly operation: 'enter'; readonly value: unknown; readonly depth: number; readonly key?: PropertyKey }
    | { readonly operation: 'leave'; readonly value: object }
  > = [{ operation: 'enter', value: input, depth: 0 }];

  let nodes = 0;
  while (pending.length > 0) {
    const current = pending.pop();
    if (!current) break;
    if (current.operation === 'leave') {
      activeObjects.delete(current.value);
      continue;
    }
    nodes += 1;
    if (options.maxNodes !== undefined && nodes > options.maxNodes) return false;
    if (options.maxDepth !== undefined && current.depth > options.maxDepth) {
      return false;
    }
    if (current.value === null || typeof current.value !== 'object') {
      if (options.requireJsonData && current.value !== null
        && typeof current.value !== 'string' && typeof current.value !== 'boolean'
        && !(typeof current.value === 'number' && Number.isFinite(current.value))) return false;
      continue;
    }
    if (activeObjects.has(current.value)) return false;

    activeObjects.add(current.value);
    pending.push({ operation: 'leave', value: current.value });

    const collectionLimit = options.collectionLengthAt?.(current.depth, current.key) ?? options.maxCollectionLength;
    if (Array.isArray(current.value) && collectionLimit !== undefined) {
      let lengthDescriptor: PropertyDescriptor | undefined;
      try {
        lengthDescriptor = Object.getOwnPropertyDescriptor(current.value, 'length');
      } catch {
        return false;
      }
      if (
        !lengthDescriptor
        || !('value' in lengthDescriptor)
        || typeof lengthDescriptor.value !== 'number'
        || lengthDescriptor.value > collectionLimit
      ) {
        return false;
      }
    }

    let propertyKeys: readonly PropertyKey[];
    try {
      if (options.requireJsonData) {
        const prototype = Object.getPrototypeOf(current.value);
        if (prototype !== (Array.isArray(current.value) ? Array.prototype : Object.prototype)
          && prototype !== null) return false;
      }
      propertyKeys = Reflect.ownKeys(current.value);
    } catch {
      return false;
    }

    let collectionLength = 0;
    for (const propertyKey of propertyKeys) {
      if (options.requireJsonData && typeof propertyKey !== 'string') return false;
      if (
        typeof propertyKey === 'string'
        && !AGENT_JSON_OBJECT_KEY_PATTERN.test(propertyKey)
      ) {
        return false;
      }
      let descriptor: PropertyDescriptor | undefined;
      try {
        descriptor = Object.getOwnPropertyDescriptor(current.value, propertyKey);
      } catch {
        return false;
      }
      if (options.requireJsonData && (!descriptor || !('value' in descriptor))) return false;
      if (!descriptor?.enumerable) {
        if (options.requireJsonData && !(Array.isArray(current.value) && propertyKey === 'length')) return false;
        continue;
      }
      if (options.requireJsonData && Array.isArray(current.value)
        && (typeof propertyKey !== 'string' || !/^(?:0|[1-9][0-9]*)$/u.test(propertyKey))) return false;
      if (!('value' in descriptor)) return false;
      collectionLength += 1;
      if (
        collectionLimit !== undefined
        && collectionLength > collectionLimit
      ) {
        return false;
      }
      pending.push({
        operation: 'enter',
        value: descriptor.value,
        depth: current.depth + 1,
        key: propertyKey,
      });
    }
  }

  return true;
}

export function withAcyclicProtocolInput<Output>(
  schema: z.ZodType<Output>,
  options: ProtocolInputPreflightOptions = {},
): z.ZodType<Output> {
  return z.custom<unknown>(
    (input) => passesProtocolInputPreflight(input, options),
    {
      message:
        'Protocol inputs must be bounded, acyclic, and free of accessor-backed values.',
    },
  ).pipe(schema);
}

export const AgentJsonValuePortableSchema: z.ZodType<AgentJsonValue> = z.lazy(
  () =>
    z.union([
      z.string().max(AGENT_PROTOCOL_JSON_BYTES_LIMIT),
      z.number().finite(),
      z.boolean(),
      z.null(),
      z.array(AgentJsonValuePortableSchema)
        .max(AGENT_PROTOCOL_COLLECTION_MAX_LENGTH)
        .readonly(),
      z.record(
        AgentJsonObjectKeySchema,
        AgentJsonValuePortableSchema,
      ).readonly(),
    ]),
);

function addJsonByteBoundsIssue(
  value: AgentJsonValue,
  context: z.RefinementCtx,
): void {
  if (agentProtocolSerializedJsonBytes(value) > AGENT_PROTOCOL_JSON_BYTES_LIMIT) {
    context.addIssue({
      code: 'custom',
      message: `JSON values cannot exceed ${AGENT_PROTOCOL_JSON_BYTES_LIMIT} serialized bytes.`,
    });
  }
}

export const AgentJsonValueSchema: z.ZodType<AgentJsonValue> =
  withAcyclicProtocolInput(AgentJsonValuePortableSchema, {
    maxDepth: AGENT_PROTOCOL_JSON_DEPTH_LIMIT,
    maxCollectionLength: AGENT_PROTOCOL_COLLECTION_MAX_LENGTH,
  }).superRefine(addJsonByteBoundsIssue);

// ------------------------------------------------------------------------------------------------
//                Correlation Schemas
// ------------------------------------------------------------------------------------------------

export const AgentProviderRefsPortableSchema = z
  .object({
    conversationId: AgentProviderConversationIdSchema.optional(),
    historyAnchor: AgentProviderHistoryAnchorSchema.optional(),
    turnId: AgentProviderTurnRefSchema.optional(),
    itemId: AgentProviderItemRefSchema.optional(),
    requestId: AgentProviderRequestRefSchema.optional(),
  })
  .strict()
  .readonly();

export const AgentProviderRefsSchema: z.ZodType<AgentProviderRefs> =
  AgentProviderRefsPortableSchema.refine(
    (value) => Object.values(value).some((item) => item !== undefined),
    { message: 'At least one provider reference is required.' },
  );
