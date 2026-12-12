// ------------------------------------------------------------------------------------------------
//                events.ts - Provider-observed event schemas - Dependencies: semantic schemas
// ------------------------------------------------------------------------------------------------

import { z } from 'zod/v4';

import { AgentErrorContextSchema, AgentErrorSchema } from './failures.js';

import { AgentArtifactDescriptorSchema } from './artifacts.js';
import { AgentCollaborationNodePortableSchema } from './collaboration.js';
import {
  AGENT_PROTOCOL_COLLECTION_MAX_LENGTH,
  AGENT_PROTOCOL_EVENT_BYTES_LIMIT,
  AGENT_PROTOCOL_SUMMARY_MAX_LENGTH,
  AGENT_PROTOCOL_TEXT_MAX_LENGTH,
  AGENT_PROTOCOL_VERSION,
  agentProtocolSerializedJsonBytes,
} from '../foundation/types.js';
import { AGENT_REQUEST_UNAVAILABLE_REASONS, type AgentEvent, type AgentItemCompletedEvent } from '../events/types.js';
import { AgentRequestPortableSchema, AgentRequestSchema } from './requests.js';
import { AgentOperationResultPortableSchema } from './operations.js';
import { AgentGeneratedResourceDescriptorPortableSchema } from './resources.js';
import {
  AgentTokenUsageObservationPortableSchema,
  AgentTokenUsageObservationSchema,
} from './usage.js';
import {
  AGENT_CONTEXT_COMPACTION_STATES,
  AGENT_CONTEXT_MEASUREMENT_SCOPES,
  AGENT_ITEM_FINAL_CONTENT_BYTES_LIMIT,
  AGENT_ITEM_FINAL_CONTENT_CHUNKS_LIMIT,
  compareAgentItemFinalContentParts,
  type AgentContextUsage,
  type AgentTurnCompletedPayload,
} from '../turns/types.js';
import {
  AgentContentStreamKindSchema,
  AgentDiffSummarySchema,
  AgentItemCompletedSnapshotSchema,
  AgentItemSnapshotSchema,
  AgentPlanStepSchema,
  AgentTurnCompletedPayloadPortableSchema,
  AgentTurnCompletedPayloadSchema,
} from './turns.js';
import {
  AgentArtifactIdSchema,
  AgentCanonicalCodeSchema,
  AgentCanonicalIdValueSchema,
  AgentCanonicalNonBlankTextSchema,
  AgentIsoDateTimeSchema,
  AgentItemIdSchema,
  AgentProviderRefsPortableSchema,
  AgentProviderRefsSchema,
  AgentRequestIdSchema,
  AgentSessionIdSchema,
  AgentTurnIdSchema,
  withAcyclicProtocolInput,
} from './foundation.js';

// ------------------------------------------------------------------------------------------------
//                Event Schema Builders
// ------------------------------------------------------------------------------------------------

const commonFields = {
  protocolVersion: z.literal(AGENT_PROTOCOL_VERSION),
  sessionId: AgentSessionIdSchema,
  providerRefs: AgentProviderRefsPortableSchema.optional(),
  occurredAt: AgentIsoDateTimeSchema,
} as const;

function turnEvent<Type extends string, Payload extends z.ZodType>(
  type: Type,
  payload: Payload,
) {
  return z
    .object({
      ...commonFields,
      type: z.literal(type),
      turnId: AgentTurnIdSchema,
      payload,
    })
    .strict()
    .readonly();
}

function optionallyTurnScopedEvent<
  Type extends string,
  Payload extends z.ZodType,
>(type: Type, payload: Payload) {
  return z
    .object({
      ...commonFields,
      type: z.literal(type),
      turnId: AgentTurnIdSchema.optional(),
      payload,
    })
    .strict()
    .readonly();
}

const TurnStateChangedPayloadSchema = z
  .object({
    state: z.enum(['running', 'waiting_for_request']),
    requestId: AgentRequestIdSchema.optional(),
    message: z.string().max(AGENT_PROTOCOL_TEXT_MAX_LENGTH).optional(),
  })
  .strict()
  .readonly();

const ProgressUpdatedPayloadSchema = z
  .object({
    progressId: AgentCanonicalIdValueSchema,
    kind: z.enum(['task', 'hook', 'tool', 'unknown']),
    phase: z.enum(['started', 'updated', 'completed']),
    title: z.string().max(200).optional(),
    message: z.string().max(AGENT_PROTOCOL_TEXT_MAX_LENGTH).optional(),
    current: z.number().int().min(0).optional(),
    total: z.number().int().min(0).optional(),
  })
  .strict()
  .readonly();

const NonNegativeSafeIntegerSchema = z
  .number()
  .int()
  .nonnegative()
  .max(Number.MAX_SAFE_INTEGER);
const PositiveSafeIntegerSchema = z
  .number()
  .int()
  .positive()
  .max(Number.MAX_SAFE_INTEGER);

const RuntimeRetryingPayloadSchema = z.object({
  owner: z.literal('provider'),
  error: AgentErrorSchema,
  attempt: PositiveSafeIntegerSchema.optional(),
  maxAttempts: PositiveSafeIntegerSchema.optional(),
  delayMs: NonNegativeSafeIntegerSchema.optional(),
}).strict().readonly().superRefine((retry, context) => {
  if (retry.attempt !== undefined && retry.maxAttempts !== undefined && retry.attempt > retry.maxAttempts) {
    context.addIssue({
      code: 'custom',
      path: ['attempt'],
      message: 'Retry ordinal cannot exceed the maximum number of retries.',
    });
  }
});

export const AgentContextUsagePortableSchema = z
  .object({
    measurementScope: z.enum(AGENT_CONTEXT_MEASUREMENT_SCOPES),
    usedTokens: NonNegativeSafeIntegerSchema,
    maxTokens: PositiveSafeIntegerSchema,
    compaction: z
      .object({
        state: z.enum(AGENT_CONTEXT_COMPACTION_STATES),
        thresholdTokens: PositiveSafeIntegerSchema.optional(),
      })
      .strict()
      .readonly()
      .optional(),
  })
  .strict()
  .readonly();

export const AgentContextUsageSchema: z.ZodType<AgentContextUsage> =
  AgentContextUsagePortableSchema.superRefine((usage, context) => {
    if (usage.usedTokens > usage.maxTokens) {
      context.addIssue({
        code: 'custom',
        path: ['usedTokens'],
        message: 'Used context tokens cannot exceed the context maximum.',
      });
    }
    if (
      usage.compaction?.thresholdTokens !== undefined
      && usage.compaction.thresholdTokens > usage.maxTokens
    ) {
      context.addIssue({
        code: 'custom',
        path: ['compaction', 'thresholdTokens'],
        message: 'Compaction threshold cannot exceed the context maximum.',
      });
    }
  });

// ------------------------------------------------------------------------------------------------
//                Portable Union and Authoritative Refinements
// ------------------------------------------------------------------------------------------------

const UsageObservedPortableEventSchema = turnEvent(
  'usage.observed',
  AgentTokenUsageObservationPortableSchema,
);
const UsageObservedEventSchema = turnEvent('usage.observed', AgentTokenUsageObservationSchema);

function createEventSchema<
  UsageEvent extends typeof UsageObservedPortableEventSchema | typeof UsageObservedEventSchema,
>(
  completedPayload: z.ZodType<AgentTurnCompletedPayload>,
  usageEvent: UsageEvent,
) {
  return z.discriminatedUnion('type', [
    turnEvent(
      'turn.started',
      z.object({ message: z.string().max(AGENT_PROTOCOL_TEXT_MAX_LENGTH).optional() })
        .strict()
        .readonly(),
    ),
    turnEvent('turn.state_changed', TurnStateChangedPayloadSchema),
    turnEvent('turn.completed', completedPayload),
    turnEvent('item.started', AgentItemSnapshotSchema),
    turnEvent('item.updated', AgentItemSnapshotSchema),
    turnEvent('item.completed', AgentItemCompletedSnapshotSchema),
    turnEvent(
      'content.delta',
      z
        .object({
          itemId: AgentItemIdSchema,
          streamKind: AgentContentStreamKindSchema,
          delta: z.string().max(AGENT_PROTOCOL_TEXT_MAX_LENGTH),
        })
        .strict()
        .readonly(),
    ),
    turnEvent(
      'turn.plan.updated',
      z
        .object({
          explanation: z.string().max(AGENT_PROTOCOL_SUMMARY_MAX_LENGTH).optional(),
          steps: z
            .array(AgentPlanStepSchema)
            .max(AGENT_PROTOCOL_COLLECTION_MAX_LENGTH)
            .readonly(),
        })
        .strict()
        .readonly(),
    ),
    turnEvent(
      'turn.plan.proposed',
      z
        .object({
          artifactId: AgentArtifactIdSchema,
          requestId: AgentRequestIdSchema,
        })
        .strict()
        .readonly(),
    ),
    turnEvent('turn.diff.updated', AgentDiffSummarySchema),
    turnEvent(
      'request.opened',
      z.object({ request: AgentRequestPortableSchema }).strict().readonly(),
    ),
    turnEvent(
      'request.unavailable',
      z.object({
        requestId: AgentRequestIdSchema,
        reason: z.enum(AGENT_REQUEST_UNAVAILABLE_REASONS),
      }).strict().readonly(),
    ),
    turnEvent('progress.updated', ProgressUpdatedPayloadSchema),
    turnEvent('context.usage.updated', AgentContextUsagePortableSchema),
    usageEvent,
    optionallyTurnScopedEvent(
      'artifact.referenced',
      z.object({ artifact: AgentArtifactDescriptorSchema }).strict().readonly(),
    ),
    optionallyTurnScopedEvent(
      'operation.updated',
      z.object({ result: AgentOperationResultPortableSchema }).strict().readonly(),
    ),
    optionallyTurnScopedEvent(
      'collaboration.updated',
      z.object({ node: AgentCollaborationNodePortableSchema }).strict().readonly(),
    ),
    optionallyTurnScopedEvent(
      'resource.updated',
      z
        .object({ resource: AgentGeneratedResourceDescriptorPortableSchema })
        .strict()
        .readonly(),
    ),
    turnEvent('runtime.retrying', RuntimeRetryingPayloadSchema),
    optionallyTurnScopedEvent(
      'runtime.warning',
      z
        .object({
          code: AgentCanonicalCodeSchema,
          message: AgentCanonicalNonBlankTextSchema,
          context: AgentErrorContextSchema.optional(),
        })
        .strict()
        .readonly(),
    ),
    optionallyTurnScopedEvent(
      'runtime.error',
      z.object({ error: AgentErrorSchema }).strict().readonly(),
    ),
    optionallyTurnScopedEvent(
      'provider.diagnostic',
      z
        .object({
          code: AgentCanonicalCodeSchema,
          message: AgentCanonicalNonBlankTextSchema,
          context: AgentErrorContextSchema.optional(),
        })
        .strict()
        .readonly(),
    ),
  ]);
}

export const AgentEventPortableSchema = createEventSchema(
  AgentTurnCompletedPayloadPortableSchema,
  UsageObservedPortableEventSchema,
);

const finalContentEncoder = new TextEncoder();

function validateFinalContent(event: AgentItemCompletedEvent, context: z.RefinementCtx): unknown {
  const { finalContent, ...payload } = event.payload;
  if (finalContent === undefined) return event;
  if (payload.status !== 'completed' && payload.status !== 'failed' && payload.status !== 'canceled') {
    context.addIssue({ code: 'custom', path: ['payload', 'status'], message: 'Final content requires a terminal item status.' });
  }
  let bytes = 0;
  for (const [index, entry] of finalContent.entries()) {
    bytes += finalContentEncoder.encode(entry.text).byteLength;
    const previous = finalContent[index - 1];
    const partOrder = previous ? compareAgentItemFinalContentParts(previous, entry) : -1;
    const nextChunk = partOrder === 0 ? previous!.chunkIndex + 1 : 0;
    if (partOrder > 0 || entry.chunkIndex !== nextChunk) {
      context.addIssue({
        code: 'custom', path: ['payload', 'finalContent', index],
        message: 'Final content must be sorted by stream and part with contiguous zero-based chunks.',
      });
      break;
    }
  }
  if (bytes > AGENT_ITEM_FINAL_CONTENT_BYTES_LIMIT) {
    context.addIssue({
      code: 'custom', path: ['payload', 'finalContent'],
      message: `Final content cannot exceed ${AGENT_ITEM_FINAL_CONTENT_BYTES_LIMIT} UTF-8 bytes.`,
    });
  }
  // Final content has its own bounded budget. The rest of the event uses the existing envelope limit.
  return { ...event, payload };
}

export const AgentEventSchema: z.ZodType<AgentEvent> =
  withAcyclicProtocolInput(createEventSchema(
    AgentTurnCompletedPayloadSchema,
    UsageObservedEventSchema,
  ), {
    maxDepth: 32,
    maxNodes: AGENT_PROTOCOL_EVENT_BYTES_LIMIT,
    maxCollectionLength: AGENT_PROTOCOL_COLLECTION_MAX_LENGTH,
    collectionLengthAt: (depth, key) => depth === 2 && key === 'finalContent'
      ? AGENT_ITEM_FINAL_CONTENT_CHUNKS_LIMIT : undefined,
  }).superRefine((event, context) => {
    if (event.providerRefs !== undefined) {
      const providerRefs = AgentProviderRefsSchema.safeParse(event.providerRefs);
      if (!providerRefs.success) {
        for (const issue of providerRefs.error.issues) {
          context.addIssue({ ...issue, path: ['providerRefs', ...issue.path] });
        }
      }
    }

    if (event.type === 'turn.state_changed') {
      const waiting = event.payload.state === 'waiting_for_request';
      if (waiting !== (event.payload.requestId !== undefined)) {
        context.addIssue({
          code: 'custom',
          path: ['payload', 'requestId'],
          message: 'Only waiting_for_request state requires a requestId.',
        });
      }
    }

    if (event.type === 'request.opened') {
      const request = AgentRequestSchema.safeParse(event.payload.request);
      if (!request.success) {
        for (const issue of request.error.issues) {
          context.addIssue({
            ...issue,
            path: ['payload', 'request', ...issue.path],
          });
        }
      }
    }

    if (
      event.type === 'progress.updated'
      && event.payload.current !== undefined
      && event.payload.total !== undefined
      && event.payload.current > event.payload.total
    ) {
      context.addIssue({
        code: 'custom',
        path: ['payload', 'current'],
        message: 'Progress current cannot exceed total.',
      });
    }

    if (event.type === 'context.usage.updated') {
      const usage = AgentContextUsageSchema.safeParse(event.payload);
      if (!usage.success) {
        for (const issue of usage.error.issues) {
          context.addIssue({
            ...issue,
            path: ['payload', ...issue.path],
          });
        }
      }
    }

    const envelope = event.type === 'item.completed' ? validateFinalContent(event, context) : event;
    if (agentProtocolSerializedJsonBytes(envelope) > AGENT_PROTOCOL_EVENT_BYTES_LIMIT) {
      context.addIssue({
        code: 'custom',
        message: `Agent events cannot exceed ${AGENT_PROTOCOL_EVENT_BYTES_LIMIT} serialized bytes.`,
      });
    }
  });
