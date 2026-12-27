// ------------------------------------------------------------------------------------------------
//                resolutionCodec.ts - Neutral Codex request response translation
// ------------------------------------------------------------------------------------------------

import type {
  AgentAnsweredElicitationResolution,
  AgentElicitationAnswer,
  AgentRequestResolution,
} from '@agen-ai/agent-protocol';
import type { AgentRequestResolutionResult } from '@agen-ai/agent-runtime';

import { codexApprovalResponse, CODEX_PERMISSIONS_APPROVAL_METHOD } from './approvalOptions.js';
import { CODEX_MCP_ELICITATION_METHOD, codexMcpElicitationResponse } from './mapperElicitation.js';
import type { CodexPendingRequest } from './mapperTypes.js';
import { codexRecord, type CodexAppServerRequest, type CodexAppServerResponse, type CodexJsonValue } from './protocol.js';
import { codexReplyRecord } from './replyRecord.js';
import { CodexAnswerRejectedError } from './requestAnswers.js';

// ------------------------------------------------------------------------------------------------
//                Approval Resolution
// ------------------------------------------------------------------------------------------------

const CODEX_USER_NOTE_PREFIX = 'user_note: ';
/** The choice Codex's own client adds to an `isOther` question; a freeform answer is sent as it plus the note. */
const CODEX_OTHER_OPTION_LABEL = 'None of the above';

/** The exact body Codex offered for the chosen option, amendment objects included; `null` is Codex's own cancel. */
function offeredDecision(pending: CodexPendingRequest, optionId: string | null) {
  const context = pending.providerRequestContext;
  const decisions = context?.approvalDecisions;
  const decision = optionId === null
    ? context?.approvalCancel
    : decisions?.find(([offered]) => offered === optionId)?.[1];
  if (decision === undefined) {
    throw new Error(optionId === null
      ? 'Codex approval response context is unavailable.'
      : 'Codex approval resolution selected an unoffered option.');
  }
  return decision;
}

/** A persistence scope may itself be named "cancel". Only Codex's mapped decision describes the effect. */
export function codexRefusesRequest(pending: CodexPendingRequest, resolution: AgentRequestResolution): boolean {
  if (resolution.disposition === 'canceled') return true;
  if (pending.method === CODEX_MCP_ELICITATION_METHOD) {
    // MCP offers refusals both as approvals and as single-choice actions. A form value
    // named "decline" is still content in an acceptance and requires current authority.
    if (resolution.requestKind === 'elicitation') {
      const [answer] = resolution.answers;
      if (resolution.answers.length !== 1 || !answer
        || pending.providerRequestContext?.mcpFields?.[answer.fieldId]?.type !== 'action') return false;
    }
    const { action } = codexRecord(codexResponsePayloadForResolution(pending, resolution));
    return action === 'cancel' || action === 'decline';
  }
  if (pending.requestType !== 'approval' || resolution.requestKind !== 'approval') return false;
  const decision = offeredDecision(pending, resolution.optionId);
  if (pending.method === CODEX_PERMISSIONS_APPROVAL_METHOD) return decision === null;
  return decision === 'cancel' || decision === 'decline' || decision === 'abort';
}

function offeredApprovalResponse(pending: CodexPendingRequest, optionId: string | null): CodexJsonValue {
  return codexApprovalResponse(pending.method, offeredDecision(pending, optionId), pending.providerRequestContext?.approvalPermissions) as CodexJsonValue;
}

// ------------------------------------------------------------------------------------------------
//                Elicitation Resolution
// ------------------------------------------------------------------------------------------------

function uniqueAnswers(
  resolution: AgentAnsweredElicitationResolution,
): ReadonlyMap<string, AgentElicitationAnswer> {
  const answers = new Map<string, AgentElicitationAnswer>();
  for (const answer of resolution.answers) {
    if (answers.has(answer.fieldId)) {
      throw new Error('Codex user-input response contains duplicate fields.');
    }
    answers.set(answer.fieldId, answer);
  }
  return answers;
}

function providerAnswersForField(input: {
  readonly pending: CodexPendingRequest;
  readonly fieldId: string;
  readonly answer: AgentElicitationAnswer;
}): readonly string[] {
  const fieldChoices = input.pending.providerRequestContext?.fieldChoiceResponses;
  const optionResponses = fieldChoices && Object.hasOwn(fieldChoices, input.fieldId) ? fieldChoices[input.fieldId] : undefined;
  const allowOther = new Set(
    input.pending.providerRequestContext?.freeformFieldIds ?? [],
  ).has(input.fieldId);

  if (input.answer.kind === 'text') {
    if (optionResponses || input.answer.value.length === 0) {
      throw new Error('Codex user-input response has an invalid text answer.');
    }
    return [`${CODEX_USER_NOTE_PREFIX}${input.answer.value}`];
  }

  if (input.answer.kind === 'boolean') {
    if (optionResponses) {
      throw new Error('Codex user-input response has an invalid boolean answer.');
    }
    return [`${CODEX_USER_NOTE_PREFIX}${String(input.answer.value)}`];
  }

  const selectedValues = input.answer.kind === 'single_select'
    ? (input.answer.value === undefined ? [] : [input.answer.value])
    : input.answer.kind === 'multi_select'
      ? [...input.answer.values]
      : [];
  const other = input.answer.kind === 'single_select'
    || input.answer.kind === 'multi_select'
    ? input.answer.other
    : undefined;
  if (other !== undefined && !allowOther) {
    throw new Error('Codex user-input response does not allow a freeform choice.');
  }
  if (!optionResponses || selectedValues.length > 1 || (selectedValues.length === 0 && other === undefined)) {
    throw new Error('Codex user-input response has an invalid choice answer.');
  }
  const translated = selectedValues.length === 0 ? [CODEX_OTHER_OPTION_LABEL] : selectedValues.map((value) => {
    if (!Object.hasOwn(optionResponses, value)) {
      throw new Error('Codex user-input response contains an unknown field choice.');
    }
    return optionResponses[value]!;
  });
  if (other !== undefined) translated.push(`${CODEX_USER_NOTE_PREFIX}${other}`);
  return translated;
}

/**
 * Every question Codex asked, in its order, as Codex's own client answers it: a question left unanswered
 * gets an empty answer, and of questions that share an id the last asked one's answer is sent. A question
 * beyond the field limit is sent unanswered only when no asked question carries its id.
 */
function elicitationResponsePayload(
  pending: CodexPendingRequest,
  resolution: Extract<AgentRequestResolution, { requestKind: 'elicitation' }>,
): CodexJsonValue {
  if (resolution.disposition === 'canceled') return { answers: {} };

  const questionFields = pending.providerRequestContext?.questionFields;
  if (!questionFields) {
    throw new Error('Codex user-input response context is unavailable.');
  }
  const answers = uniqueAnswers(resolution);
  const askedFields = new Set(questionFields.flatMap(([, fieldId]) => fieldId ?? []));
  if ([...answers.keys()].some((fieldId) => !askedFields.has(fieldId))) {
    throw new Error('Codex user-input response does not match the pending fields.');
  }
  const askedIds = new Set(questionFields.flatMap(([questionId, fieldId]) => fieldId === null ? [] : [questionId]));
  const replies = new Map<string, CodexJsonValue>();
  for (const [questionId, fieldId] of questionFields) {
    if (fieldId === null) {
      if (!askedIds.has(questionId)) replies.set(questionId, { answers: [] });
      continue;
    }
    const answer = answers.get(fieldId);
    replies.set(questionId, { answers: answer ? providerAnswersForField({ pending, fieldId, answer }) : [] });
  }
  return { answers: codexReplyRecord([...replies]) };
}

// ------------------------------------------------------------------------------------------------
//                Public Codec
// ------------------------------------------------------------------------------------------------

/** Codex's own cancel answer for a surfaced request nobody can answer any more. */
export function codexCanceledResponse(pending: CodexPendingRequest): CodexJsonValue {
  if (pending.requestType === 'approval') return offeredApprovalResponse(pending, null);
  if (pending.requestType === 'mcp_elicitation') return codexMcpElicitationResponse(pending.providerRequestContext, null);
  return { answers: {} };
}

export type CodexUnsurfacedRequestReply = Readonly<{
  outcome: 'canceled' | 'tool_unavailable' | 'unsupported';
  response: CodexAppServerResponse;
}>;

export const CODEX_DYNAMIC_TOOL_CALL_METHOD = 'item/tool/call';
export const CODEX_DYNAMIC_TOOL_UNAVAILABLE_TEXT = 'No client handler is registered for this dynamic tool in this session.';

/**
 * How the provider answers a request no turn holds, so Codex never waits on it: Codex's own cancel for a
 * prompt (one beyond a turn's queue, or a legacy approval); for a client dynamic tool (one Codex restored
 * with a thread another client created), the tool response Codex documents, failed, since no application
 * handler is registered; and JSON-RPC's method-not-found for a callback the provider never opts into and
 * for any method it does not know.
 */
export function codexUnsurfacedRequestReply(message: CodexAppServerRequest): CodexUnsurfacedRequestReply {
  const params = codexRecord(message.params);
  const canceled = (result: CodexJsonValue): CodexUnsurfacedRequestReply => ({ outcome: 'canceled', response: { id: message.id, result } });
  switch (message.method) {
    case 'item/commandExecution/requestApproval':
    case 'item/fileChange/requestApproval': {
      const offered = params.availableDecisions;
      return canceled({ decision: !Array.isArray(offered) || offered.includes('cancel') ? 'cancel' : 'decline' });
    }
    case 'item/permissions/requestApproval':
      return canceled({ permissions: {} });
    case CODEX_MCP_ELICITATION_METHOD:
      return canceled({ action: 'cancel' });
    case 'item/tool/requestUserInput':
      return canceled({ answers: {} });
    case 'execCommandApproval':
    case 'applyPatchApproval':
      return canceled({ decision: 'abort' });
    case CODEX_DYNAMIC_TOOL_CALL_METHOD:
      return { outcome: 'tool_unavailable', response: { id: message.id, result: {
        contentItems: [{ type: 'inputText', text: CODEX_DYNAMIC_TOOL_UNAVAILABLE_TEXT }],
        success: false,
      } } };
    default:
      return { outcome: 'unsupported', response: {
        id: message.id, error: { code: -32601, message: 'The AgenAI Codex provider does not answer this Codex request.' },
      } };
  }
}

export function codexUnsurfacedRequestResponse(message: CodexAppServerRequest): CodexAppServerResponse {
  return codexUnsurfacedRequestReply(message).response;
}

/** The result for an answer the request's own constraints forbid: nothing was written, so the user can answer again. */
export function codexRejectedAnswer(error: unknown): AgentRequestResolutionResult | undefined {
  if (!(error instanceof CodexAnswerRejectedError)) return undefined;
  return { status: 'rejected', requestState: 'pending', error: {
    code: 'codex_request_answer_invalid', message: error.message, category: 'invalid_request', recovery: { kind: 'retry' },
  } };
}

/**
 * Throws `CodexAnswerRejectedError`, before anything is written, for an answer outside the request's own
 * bounds. A canceled resolution is the person's cancel, sent as Codex's client sends it.
 */
export function codexResponsePayloadForResolution(
  pending: CodexPendingRequest,
  resolution: AgentRequestResolution,
): CodexJsonValue {
  const expected = pending.requestType === 'approval' ? 'approval' : 'elicitation';
  if (resolution.requestKind !== expected) throw new Error(`Codex request resolution kind does not match ${expected}.`);
  const userCancel = pending.providerRequestContext?.userCancel;
  if (resolution.disposition === 'canceled' && userCancel !== undefined) return userCancel as CodexJsonValue;
  if (resolution.requestKind === 'approval') {
    return offeredApprovalResponse(pending, resolution.disposition === 'canceled' ? null : resolution.optionId);
  }
  if (pending.requestType === 'mcp_elicitation') {
    return codexMcpElicitationResponse(
      pending.providerRequestContext,
      resolution.disposition === 'canceled' ? null : resolution,
    );
  }
  return elicitationResponsePayload(pending, resolution);
}
