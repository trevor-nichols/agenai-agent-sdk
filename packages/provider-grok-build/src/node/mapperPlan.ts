// ------------------------------------------------------------------------------------------------
//                mapperPlan.ts - Complete ACP plan snapshot normalization
// ------------------------------------------------------------------------------------------------

import { createHash } from 'node:crypto';

import { AGENT_PROTOCOL_COLLECTION_MAX_LENGTH, AGENT_PROTOCOL_EVENT_BYTES_LIMIT } from '@agen-ai/agent-protocol';

import {
  createGrokBuildRuntimeEvent,
  grokBuildLocalId,
  grokBuildProviderRefs,
} from './mapperEvent.js';
import { grokBuildRecord } from './mapperPayloads.js';
import { displayText } from './displayText.js';
import {
  type GrokBuildMappedUpdate,
  type GrokBuildTurnMappingContext,
  type GrokBuildTurnMappingState,
} from './mapperTypes.js';

// ------------------------------------------------------------------------------------------------
//                Mapping
// ------------------------------------------------------------------------------------------------

export function mapGrokBuildPlanUpdate(input: {
  readonly update: Readonly<Record<string, unknown>>;
  readonly context: GrokBuildTurnMappingContext;
  readonly state: GrokBuildTurnMappingState;
  readonly occurredAt: string;
  readonly method: string;
}): GrokBuildMappedUpdate {
  const entries = (Array.isArray(input.update.entries) ? input.update.entries : []).slice(0, AGENT_PROTOCOL_COLLECTION_MAX_LENGTH).flatMap((value, index) => {
    const entry = grokBuildRecord(value, 'grok_build_plan_invalid');
    if (typeof entry.content !== 'string') return [];
    const text = displayText(entry.content, 'plan.step') ?? '[REDACTED]';
    const status = ['pending', 'in_progress', 'completed'].includes(String(entry.status))
      ? entry.status as 'pending' | 'in_progress' | 'completed'
      : 'pending';
    const priority = ['high', 'medium', 'low'].includes(String(entry.priority))
      ? entry.priority as 'low' | 'medium' | 'high'
      : 'medium';
    return [{ stepId: grokBuildLocalId('plan-step', `${index}:${text}`), text, status, priority }];
  });
  const signature = createHash('sha256')
    .update(JSON.stringify(entries))
    .digest('hex');
  if (signature === input.state.planSignature) return { events: [] };
  if (
    Buffer.byteLength(JSON.stringify({ steps: entries }), 'utf8') >
    AGENT_PROTOCOL_EVENT_BYTES_LIMIT
  ) {
    return { events: [] };
  }
  input.state.planSignature = signature;
  return {
    events: [
      createGrokBuildRuntimeEvent(
        input.context,
        input.occurredAt,
        {
          method: input.method,
          payload: { sessionUpdate: 'plan', signature },
        },
        {
          type: 'turn.plan.updated',
          providerRefs: grokBuildProviderRefs(input.context),
          payload: { steps: entries },
        },
      ),
    ],
  };
}
