// ------------------------------------------------------------------------------------------------
//                mapperInteractions.ts - Grok questions as elicitations and plan reviews as approvals
// ------------------------------------------------------------------------------------------------

import { createHash } from 'node:crypto';

import { assertBoundedAcpJson, resolveAcpProtocolLimits } from '@agen-ai/acp-transport';
import {
  AGENT_ELICITATION_FIELDS_MAX_LENGTH,
  AGENT_ELICITATION_OPTIONS_MAX_LENGTH,
  AGENT_PROTOCOL_SUMMARY_MAX_LENGTH,
  parseAgentApprovalOptionId,
  parseAgentArtifactId,
  parseAgentRequestFieldId,
  type AgentElicitationField,
  type AgentRequest,
  type AgentRequestResolution,
} from '@agen-ai/agent-protocol';
import type { AgentProviderEventOutput, AgentProviderOutput } from '@agen-ai/agent-runtime';

import { createProviderLocalEventId } from '@agen-ai/provider-kit/node';
import {
  assertProviderPlanMarkdown,
  PROVIDER_PLAN_MARKDOWN_MAX_BYTES,
  createProviderPlanArtifactCandidate,
} from '@agen-ai/provider-kit/node';
import { GROK_BUILD_ACP_LIMITS } from './constants.js';
import { createGrokBuildRuntimeEvent, grokBuildProviderRefs } from './mapperEvent.js';
import { displayText, boundGrokBuildText, hasGrokBuildDisplayPolicy } from './displayText.js';
import { grokBuildCredentialText } from './credentials.js';
import { containsGrokBuildSensitiveText } from './mapperPayloads.js';
import {
  grokBuildCanonicalRequestId,
  grokBuildProviderRequestKey,
  openedEvents,
  openGrokBuildPermission,
  type GrokBuildOpenedRequest,
} from './mapperRequests.js';
import type { GrokBuildPendingRequest, GrokBuildTurnMappingContext, GrokBuildTurnMappingState } from './mapperTypes.js';
import type { GrokBuildNativeRequest } from './nativeRequests.js';
import { openGrokBuildFolderTrust } from './mapperFolderTrust.js';
import type { GrokBuildTurnPublication } from './turnPublication.js';
import { grokBuildTurnFailure } from './turnErrors.js';

/** Grok's own empty-plan text, shown when it leaves plan mode without a plan file. */
const GROK_BUILD_EMPTY_PLAN_MARKDOWN = '# No plan written yet\n\n(Grok exited plan mode without writing a plan.)';

interface Mapping {
  readonly request: GrokBuildNativeRequest;
  readonly context: GrokBuildTurnMappingContext;
  readonly state: GrokBuildTurnMappingState;
  readonly occurredAt: string;
}

function record(value: unknown): Readonly<Record<string, unknown>> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Readonly<Record<string, unknown>>
    : {};
}

function openNative(mapping: Mapping): GrokBuildOpenedRequest | null {
  switch (mapping.request.kind) {
    case 'permission': return openGrokBuildPermission(mapping);
    case 'question': return openGrokBuildQuestion(mapping);
    case 'plan': return openGrokBuildPlanReview(mapping);
    case 'trust': return openGrokBuildFolderTrust(mapping);
  }
}

/**
 * Native prompts belong to the turn that received them, including requests from an unidentified child.
 * Their origin stays independent of whether the collaboration graph has already discovered it.
 */
export function openGrokBuildNativeRequest(
  mapping: Mapping,
  publication: GrokBuildTurnPublication,
): GrokBuildOpenedRequest | AgentProviderEventOutput {
  const tools = new Set(mapping.state.tools.keys());
  try {
    const opened = openNative(mapping);
    if (opened) {
      publication.prepareRequest(opened.outputs);
      return opened;
    }
  } catch {
    // Publication errors may contain native values. Only the provider's error code reaches the application.
  }
  mapping.state.requests.delete(grokBuildCanonicalRequestId(mapping.request, mapping.context));
  for (const toolCallId of mapping.state.tools.keys()) if (!tools.has(toolCallId)) mapping.state.tools.delete(toolCallId);
  return createGrokBuildRuntimeEvent(mapping.context, mapping.occurredAt, null, {
    type: 'runtime.error',
    providerRefs: grokBuildProviderRefs(mapping.context),
    payload: { error: grokBuildTurnFailure('grok_build_request_publication_failed') },
  });
}

function pendingFor(mapping: Mapping, answer: GrokBuildPendingRequest['answer']): GrokBuildPendingRequest {
  const pending: GrokBuildPendingRequest = {
    kind: mapping.request.kind,
    providerRequestKey: grokBuildProviderRequestKey(mapping.request.requestId),
    canonicalRequestId: grokBuildCanonicalRequestId(mapping.request, mapping.context),
    native: mapping.request,
    answer,
    status: 'pending',
    resolutionEmitted: false,
  };
  mapping.state.requests.set(pending.canonicalRequestId, pending);
  return pending;
}

// ------------------------------------------------------------------------------------------------
//                Questions
// ------------------------------------------------------------------------------------------------

/** `question` and each option `label` are Grok's own text, which its answer is keyed by; `shown` is the member's. */
interface NativeQuestion {
  readonly question: string;
  readonly shown?: string;
  readonly multiSelect: boolean;
  readonly options: readonly Readonly<{ nativeLabel: string; shown?: string; shownDescription?: string }>[];
}

const ACP_LIMITS = resolveAcpProtocolLimits(GROK_BUILD_ACP_LIMITS);

/**
 * Grok's answer is keyed by its question text, so questions sharing a text, which would lose one answer,
 * or a text ACP cannot carry as a reply key are never asked.
 */
function answerableKeys(questions: readonly NativeQuestion[]): boolean {
  if (new Set(questions.map(({ question }) => question)).size < questions.length) return false;
  try {
    assertBoundedAcpJson({ answers: Object.fromEntries(questions.map(({ question }) => [question, []])) }, ACP_LIMITS);
    return true;
  } catch {
    return false;
  }
}

/** Two of Grok's labels the member could no longer tell apart once their secrets are removed. */
function indistinct(question: NativeQuestion): boolean {
  return new Set(question.options.map((option) => option.shown)).size < new Set(question.options.map((option) => grokBuildCredentialText(option.nativeLabel))).size;
}

/**
 * Returns null when the questions exceed what an elicitation can show, when a question's text or one of its
 * labels cannot be shown without a secret or a credential URL, or when the question texts cannot key Grok's
 * answers; Grok then gets its own cancel.
 */
export function openGrokBuildQuestion(mapping: Mapping): GrokBuildOpenedRequest | null {
  const raw = Array.isArray(mapping.request.params.questions) ? mapping.request.params.questions : [];
  const questions: NativeQuestion[] = raw.map((entry) => {
    const value = record(entry);
    const options = (Array.isArray(value.options) ? value.options : []).flatMap((option) => {
      const { label, description } = record(option);
      if (typeof label !== 'string') return [];
      const shownDescription = typeof description === 'string' ? displayText(description, 'elicitation.description') : undefined;
      return [{ nativeLabel: label, shown: displayText(label, 'elicitation.option'), ...(shownDescription ? { shownDescription } : {}) }];
    });
    const question = typeof value.question === 'string' ? value.question : '';
    return { question, shown: displayText(question, 'elicitation.question'), multiSelect: value.multiSelect === true, options };
  });
  if (questions.length === 0 || questions.length > AGENT_ELICITATION_FIELDS_MAX_LENGTH
    || questions.some((question) => !question.shown || question.options.length > AGENT_ELICITATION_OPTIONS_MAX_LENGTH
      || question.options.some((option) => !option.shown) || indistinct(question))
    || !answerableKeys(questions)) {
    return null;
  }
  const fields: AgentElicitationField[] = questions.map((question, index) => {
    const shown = question.shown!;
    const base = {
      fieldId: parseAgentRequestFieldId(`question-${index + 1}`),
      label: boundGrokBuildText(shown, 200),
      ...(shown.length > 200 ? { description: boundGrokBuildText(shown, AGENT_PROTOCOL_SUMMARY_MAX_LENGTH) } : {}),
      required: true,
      sensitivity: 'ordinary' as const,
    };
    const options = question.options.map((option, optionIndex) => ({
      value: `option-${optionIndex + 1}`,
      label: option.shown!,
      ...(option.shownDescription ? { description: option.shownDescription } : {}),
    }));
    if (options.length === 0) return { ...base, kind: 'text' as const, multiline: true, maxLength: 4_000 };
    return question.multiSelect
      ? { ...base, kind: 'multi_select' as const, options, allowOther: true, maxSelections: options.length }
      : { ...base, kind: 'single_select' as const, options, allowOther: true };
  });
  const pending = pendingFor(mapping, (resolution: AgentRequestResolution) => {
    if (resolution.requestKind !== 'elicitation') throw new Error('grok_build_question_resolution_invalid');
    if (resolution.disposition === 'canceled') return null;
    const answers: Array<readonly [string, string[]]> = [];
    const annotations: Array<readonly [string, { notes: string }]> = [];
    questions.forEach((question, index) => {
      const answer = resolution.answers.find((candidate) => candidate.fieldId === `question-${index + 1}`);
      const chosen = answer?.kind === 'single_select' ? (answer.value ? [answer.value] : [])
        : answer?.kind === 'multi_select' ? answer.values : [];
      const labels = chosen.flatMap((value) => {
        const option = question.options[Number(value.replace('option-', '')) - 1];
        return option ? [option.nativeLabel] : [];
      });
      const other = answer?.kind === 'text' ? answer.value : answer?.kind === 'single_select' || answer?.kind === 'multi_select' ? answer.other : undefined;
      if (other) annotations.push([question.question, { notes: other }]);
      answers.push([question.question, labels.length > 0 ? labels : ['Other']]);
    });
    return { outcome: 'accepted', answers: Object.fromEntries(answers),
      ...(annotations.length > 0 ? { annotations: Object.fromEntries(annotations) } : {}),
    };
  });
  const request: AgentRequest = {
    requestKind: 'elicitation',
    requestId: pending.canonicalRequestId,
    prompt: questions.length === 1 ? questions[0]!.shown! : 'Grok has questions for you.',
    fields,
  };
  return { pending, outputs: openedEvents(mapping, pending, request, 'Grok is waiting for an answer.') };
}

// ------------------------------------------------------------------------------------------------
//                Plan Review
// ------------------------------------------------------------------------------------------------

const PLAN_ANSWERS = Object.freeze({
  approve: { label: 'Approve the plan and start building', decision: 'approved', outcome: 'approved' },
  'request-changes': { label: 'Request changes', decision: 'denied', outcome: 'request_changes' },
  abandon: { label: 'Quit plan', decision: 'denied', outcome: 'abandoned' },
} as const);

/**
 * `exit_plan_mode` becomes a plan artifact, `turn.plan.proposed` and an approval with Grok's three answers.
 * The artifact is Grok's Markdown byte for byte; a plan the artifact policy refuses, oversized ones
 * included, is never offered and Grok gets its own cancel.
 */
export function openGrokBuildPlanReview(mapping: Mapping): GrokBuildOpenedRequest | null {
  const planContent = mapping.request.params.planContent;
  const nativeMarkdown = typeof planContent === 'string' && planContent.length > 0 ? planContent : undefined;
  const markdown = nativeMarkdown === undefined ? GROK_BUILD_EMPTY_PLAN_MARKDOWN : displayText(nativeMarkdown, 'plan.markdown');
  if (markdown === undefined) return null;
  try {
    if (Buffer.byteLength(markdown) > PROVIDER_PLAN_MARKDOWN_MAX_BYTES) return null;
    if (hasGrokBuildDisplayPolicy()) assertProviderPlanMarkdown({
      markdown: grokBuildCredentialText(nativeMarkdown ?? markdown), providerIdentifiers: [mapping.context.providerThreadId], containsProviderPrivateMaterial: containsGrokBuildSensitiveText,
    });
  } catch {
    return null;
  }
  const digest = createHash('sha256').update(nativeMarkdown ?? markdown, 'utf8').digest('hex');
  const pending = pendingFor(mapping, (resolution: AgentRequestResolution) => {
    if (resolution.requestKind !== 'approval') throw new Error('grok_build_plan_resolution_invalid');
    if (resolution.disposition === 'canceled') return null;
    const answer = PLAN_ANSWERS[resolution.optionId as keyof typeof PLAN_ANSWERS];
    if (!answer) throw new Error('grok_build_plan_option_unoffered');
    return { outcome: answer.outcome };
  });
  const artifactId = parseAgentArtifactId(createProviderLocalEventId('grok', 'plan', [
    mapping.context.sessionId, pending.canonicalRequestId, digest,
  ].join('\0')));
  const request: AgentRequest = {
    requestKind: 'approval',
    requestId: pending.canonicalRequestId,
    prompt: 'Grok proposed a plan and asks whether to start building.',
    subject: { kind: 'plan', title: 'Grok plan', artifactId },
    options: Object.entries(PLAN_ANSWERS).map(([optionId, answer]) => ({
      optionId: parseAgentApprovalOptionId(optionId),
      label: answer.label,
      decision: answer.decision,
      consequence: { kind: 'scoped', persistence: 'once', scope: { kind: 'exact_action' } },
    })),
  };
  const outputs: AgentProviderOutput[] = [
    { kind: 'artifact', candidate: createProviderPlanArtifactCandidate({
      artifactId, displayName: 'Grok plan', summary: 'Grok proposed a plan for approval.', markdown,
    }) },
    createGrokBuildRuntimeEvent(mapping.context, mapping.occurredAt, null, {
      type: 'turn.plan.proposed',
      providerRefs: grokBuildProviderRefs({ ...mapping.context, providerThreadId: pending.native.requestingSessionId },
        undefined, pending.providerRequestKey),
      payload: { artifactId, requestId: pending.canonicalRequestId },
    }),
    ...openedEvents(mapping, pending, request, 'Grok is waiting for a plan review.'),
  ];
  return { pending, outputs };
}
