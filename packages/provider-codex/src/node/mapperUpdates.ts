// ------------------------------------------------------------------------------------------------
//                mapperUpdates.ts - Codex plan, diff, and progress mapping - Dependencies: event
// ------------------------------------------------------------------------------------------------

import {
  AGENT_PROTOCOL_SUMMARY_MAX_LENGTH,
  AGENT_PROTOCOL_TEXT_MAX_LENGTH,
} from '@agen-ai/agent-protocol';

import {
  codexLocalId,
  codexProviderRefs,
  createCodexRuntimeEvent,
} from './mapperEvent.js';
import { safeCodexPlainText } from './mapperPayloads.js';
import { codexGuardedText, codexPublishedText } from './displayText.js';
import { summarizeCodexDiff } from './diffSummary.js';
import type {
  CodexMappedMessage,
  CodexRuntimeMappingContext,
  CodexRuntimeMappingHints,
} from './mapperTypes.js';
import type { CodexJsonObject } from './protocol.js';
import {
  codexRecord,
  codexString,
  codexTurnId,
} from './protocol.js';

// ------------------------------------------------------------------------------------------------
//                Plan And Diff Updates
// ------------------------------------------------------------------------------------------------

function planStepStatus(
  value: unknown,
): 'pending' | 'in_progress' | 'completed' {
  switch (value) {
    case 'inProgress':
      return 'in_progress';
    case 'completed':
      return 'completed';
    default:
      return 'pending';
  }
}

function planSteps(params: CodexJsonObject) {
  if (!Array.isArray(params.plan)) return [];
  const providerTurnId = codexTurnId(params) ?? 'unscoped-turn';
  return params.plan.slice(0, 100).flatMap((value, index) => {
    const step = codexRecord(value);
    const text = safeCodexPlainText(step.step, AGENT_PROTOCOL_TEXT_MAX_LENGTH, 'plan_step');
    if (text === undefined) return [];
    return [
      {
        stepId: codexLocalId(
          'plan-step',
          `${providerTurnId}:position-${index + 1}`,
        ),
        text,
        status: planStepStatus(step.status),
      },
    ];
  });
}

function mapPlanOrDiff(
  method: string,
  params: CodexJsonObject,
  context: CodexRuntimeMappingContext,
): CodexMappedMessage | null {
  if (method === 'turn/plan/updated') {
    const explanation = safeCodexPlainText(params.explanation, AGENT_PROTOCOL_SUMMARY_MAX_LENGTH, 'plan_explanation');
    return {
      events: [
        createCodexRuntimeEvent(context, method, params, {
          type: 'turn.plan.updated',
          providerRefs: codexProviderRefs(params),
          payload: {
            ...(explanation === undefined ? {} : { explanation }),
            steps: planSteps(params),
          },
        }),
      ],
    };
  }
  if (method === 'turn/diff/updated') {
    return {
      events: [
        createCodexRuntimeEvent(context, method, params, {
          type: 'turn.diff.updated',
          providerRefs: codexProviderRefs(params),
          // Provider-native progress is useful while the turn runs, but the
          // supervisor's host-observed review is the only retained authority.
          payload: summarizeCodexDiff(params.diff),
        }),
      ],
    };
  }
  return null;
}

// ------------------------------------------------------------------------------------------------
//                Provider Progress
// ------------------------------------------------------------------------------------------------

function progressPhase(method: string): 'started' | 'updated' | 'completed' {
  if (method.endsWith('/started')) return 'started';
  if (method.endsWith('/completed')) return 'completed';
  return 'updated';
}

function mapProgress(
  method: string,
  params: CodexJsonObject,
  context: CodexRuntimeMappingContext,
  hints: CodexRuntimeMappingHints,
): CodexMappedMessage | null {
  if (
    ![
      'hook/started',
      'hook/completed',
      'item/mcpToolCall/progress',
    ].includes(method)
  ) {
    return null;
  }
  const hook = codexRecord(params.run);
  const isHook = method.startsWith('hook/');
  const hookRunId = codexString(hook.id);
  const hookEventName = codexString(hook.eventName);
  if (isHook && hookRunId && hookEventName) hints.observations?.hookNames.set(hookRunId, hookEventName);
  const providerRefs = codexProviderRefs(params);
  const progressIdentity = isHook
    ? (hookRunId ?? `${providerRefs?.turnId ?? 'turn'}:hook`)
    : (providerRefs?.itemId ?? `${providerRefs?.turnId ?? 'turn'}:mcp-tool`);
  const progressId = codexLocalId('progress', progressIdentity);
  const title = isHook ? codexGuardedText(hook.eventName, { role: 'hook_name', maxLength: 200, canonical: false })?.text : undefined;
  const message = codexPublishedText(isHook ? hook.statusMessage : params.message, {
    role: 'progress_message', maxLength: AGENT_PROTOCOL_TEXT_MAX_LENGTH, canonical: false,
  })?.text;
  return {
    events: [
      createCodexRuntimeEvent(context, method, params, {
        type: 'progress.updated',
        providerRefs,
        payload: {
          progressId,
          kind: isHook ? 'hook' : 'tool',
          phase: progressPhase(method),
          ...(title === undefined ? {} : { title }),
          ...(message === undefined ? {} : { message }),
        },
      }),
    ],
  };
}

// ------------------------------------------------------------------------------------------------
//                Public Update Mapper
// ------------------------------------------------------------------------------------------------

export function mapCodexUpdateNotification(
  method: string,
  params: CodexJsonObject,
  context: CodexRuntimeMappingContext,
  hints: CodexRuntimeMappingHints = {},
): CodexMappedMessage | null {
  return (
    mapPlanOrDiff(method, params, context) ??
    mapProgress(method, params, context, hints)
  );
}
