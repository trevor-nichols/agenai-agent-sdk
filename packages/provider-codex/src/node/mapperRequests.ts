// ------------------------------------------------------------------------------------------------
//                mapperRequests.ts - Codex approval and input mapping - Dependencies: event
// ------------------------------------------------------------------------------------------------

import { AGENT_PROTOCOL_TEXT_MAX_LENGTH, parseAgentArtifactId, parseAgentItemId, parseAgentRequestId, type AgentJsonValue } from '@agen-ai/agent-protocol';
import { createAgentArtifactOutput } from '@agen-ai/agent-runtime';

import { CODEX_PERMISSIONS_APPROVAL_METHOD } from './approvalOptions.js';
import { fitCodexRequestContext } from './credentialBoundary.js';
import { codexEndedDeltaEvents } from './mapperDeltas.js';
import { boundCodexText, codexGuardedText, codexPromptFieldEdited, withCodexPromptEdits } from './displayText.js';
import { boundCodexRequestDisplay, codexRequestDisplayBudget, codexRequestDisplayWarnings, renderCodexRequest,
  type CodexRequestDraft } from './requestDisplay.js';
import { CODEX_MCP_ELICITATION_METHOD, codexMcpElicitationRequestKey } from './mapperElicitation.js';
import {
  codexItemId,
  codexLocalId,
  codexProviderRefs,
  codexRequestId,
  createCodexRuntimeEvent,
} from './mapperEvent.js';
import {
  approvalDetails,
  pendingRequest,
  requestType,
  type MappedRequestDetails,
} from './mapperRequestDetails.js';
import { classifyCodexApprovalItem } from './mapperItems.js';
import { codexProjectNativeParams } from './nativeFieldShapes.js';
import { codexMcpElicitationDetails, codexUnavailableMcpForm, fitCodexMcpForm } from './mapperRequestForms.js';
import { approvalSubject, codexCommandPreview, requestPrompt } from './mapperRequestPrompts.js';
import { userInputDetails } from './mapperRequestQuestions.js';
import { codexMcpToolApproval } from './mcpToolApproval.js';
import type {
  CodexMappedMessage,
  CodexProviderRequestContext,
  CodexRuntimeMappingContext,
  CodexRuntimeMappingHints,
} from './mapperTypes.js';
import type {
  CodexAppServerRequest,
  CodexJsonObject,
} from './protocol.js';
import { codexIdString, codexJsonRpcIdKey, codexRecord, codexString } from './protocol.js';

// ------------------------------------------------------------------------------------------------
//                Request Normalization
// ------------------------------------------------------------------------------------------------


/** The server requests an application can answer; any other Codex request is answered by the provider. */
export const CODEX_SURFACED_REQUEST_METHODS: ReadonlySet<string> = new Set([
  'item/commandExecution/requestApproval',
  'item/fileChange/requestApproval',
  CODEX_PERMISSIONS_APPROVAL_METHOD,
  'item/tool/requestUserInput',
  CODEX_MCP_ELICITATION_METHOD,
]);

const COMMAND_APPROVAL_METHOD = 'item/commandExecution/requestApproval';

/** A managed checkpoint: Codex starts the command's own item, under the same item id, only once it is approved. */
const humanCommand = (method: string, params: CodexJsonObject) => method === COMMAND_APPROVAL_METHOD && params.kind === 'humanCommand';

/**
 * Approvals whose subject item stands only for the request: a permissions prompt (keyed by Codex's item),
 * an MCP tool-call prompt, which Codex sends before the tool call's own item exists, and a `humanCommand`
 * checkpoint.
 */
export function codexRequestSubjectApproval(method: string, params: CodexJsonObject): boolean {
  return method === CODEX_PERMISSIONS_APPROVAL_METHOD || method === CODEX_MCP_ELICITATION_METHOD || humanCommand(method, params);
}

function approvalItemId(method: string, params: CodexJsonObject, providerRequestId: string, requestKey: string): string {
  if (method === CODEX_PERMISSIONS_APPROVAL_METHOD) return codexLocalId('item', `permissions:${codexString(params.itemId) ?? providerRequestId}`);
  if (method === CODEX_MCP_ELICITATION_METHOD) return codexLocalId('item', `mcp-tool-approval:${requestKey}`);
  if (humanCommand(method, params)) return codexLocalId('item', `human-command:${requestKey}`);
  return codexItemId(params, 'approval');
}

/**
 * Native object keys are data, including unknown decision names and form choices. Represent those
 * maps as entries in the published context so the runtime can validate it without censoring a key.
 * Resolution uses the exact native values in the pending request.
 */
function nativeEntries(value: AgentJsonValue): AgentJsonValue {
  if (value === null || typeof value !== 'object') return value;
  const entries: AgentJsonValue[] = [];
  const walk = (part: AgentJsonValue, path: readonly (string | number)[]) => {
    if (part === null || typeof part !== 'object') {
      entries.push([path, 'value', part]);
    } else if (Array.isArray(part)) {
      entries.push([path, 'array']);
      part.forEach((entry, index) => walk(entry, [...path, index]));
    } else {
      entries.push([path, 'object']);
      for (const [key, entry] of Object.entries(part)) walk(entry, [...path, key]);
    }
  };
  walk(value, []);
  return { entries };
}

function publishedRequestContext(context: CodexProviderRequestContext) {
  const {
    approvalDecisions, approvalCancel, approvalPermissions, userCancel, fieldResponseIds, questionFields, fieldChoiceResponses, mcpFields,
    mcpProperties: _mcpProperties, mcpOverflow: _mcpOverflow, ...fixed
  } = context;
  const shownQuestionKey = (key: string) =>
    codexGuardedText(key, { role: 'diagnostic', maxLength: AGENT_PROTOCOL_TEXT_MAX_LENGTH, canonical: false })!.text;
  const candidate = {
    ...fixed,
    ...(approvalDecisions === undefined ? {} : { approvalDecisions: approvalDecisions.map(([key, decision]) => [key, nativeEntries(decision)]) }),
    ...(approvalCancel === undefined ? {} : { approvalCancel: nativeEntries(approvalCancel) }),
    ...(approvalPermissions === undefined ? {} : { approvalPermissions: nativeEntries(approvalPermissions) }),
    ...(userCancel === undefined ? {} : { userCancel: nativeEntries(userCancel) }),
    ...(fieldResponseIds === undefined ? {} : { fieldResponseIds: Object.entries(fieldResponseIds).map(([id, key]) => [id, shownQuestionKey(key)]) }),
    ...(questionFields === undefined ? {} : { questionFields: questionFields.map(([key, id]) => [shownQuestionKey(key), id]) }),
    ...(fieldChoiceResponses === undefined ? {} : {
      fieldChoiceResponses: Object.entries(fieldChoiceResponses).map(([field, options]) => [field, Object.entries(options)]),
    }),
    ...(mcpFields === undefined ? {} : { mcpFields: Object.entries(mcpFields).map(([field, { replies, ...response }]) => [
      field, {
        ...response,
        ...(replies === undefined ? {} : { replies: Object.entries(replies).map(([choice, reply]) => [choice, nativeEntries(reply)]) }),
      },
    ]) }),
  };
  return fitCodexRequestContext(candidate).data;
}

// ------------------------------------------------------------------------------------------------
//                Public Request Mappers
// ------------------------------------------------------------------------------------------------

export function mapCodexServerRequest(
  message: CodexAppServerRequest,
  context: CodexRuntimeMappingContext,
  hints: CodexRuntimeMappingHints = {},
): CodexMappedMessage {
  const params = codexRecord(message.params);
  const nativeType = requestType(message.method);
  const requestKey = nativeType === 'mcp_elicitation'
    ? codexMcpElicitationRequestKey(params, message.id)
    : codexRequestId(message.method, params);
  const type = nativeType === 'mcp_elicitation' && codexMcpToolApproval(params) ? 'approval' : nativeType;
  const patchItem = message.method === 'item/fileChange/requestApproval' ? codexItemId(params, 'approval') : undefined;
  const editedFields = new Set(patchItem === undefined ? undefined : hints.observations?.filePreviewEdits?.get(patchItem));
  const patchTail = patchItem === undefined ? [] : withCodexPromptEdits(editedFields,
    () => codexEndedDeltaEvents(params, context, patchItem, false));
  const details: MappedRequestDetails = withCodexPromptEdits(editedFields, () => {
    const fields = type === 'mcp_elicitation' ? codexMcpElicitationDetails(params, requestKey)
      : type === 'user_input' ? userInputDetails(params, requestKey) : undefined;
    return fields ? { ...fields, providerRequestContext: { version: 1, ...fields.providerRequestContext } }
      : approvalDetails(message.method, params);
  });
  const nativeContext: CodexProviderRequestContext = {
    ...(details.providerRequestContext ?? {}),
    version: 1,
    providerResponseId: message.id,
  };
  const nativePending = pendingRequest(
    message,
    params,
    context,
    requestKey,
    nativeContext,
    hints,
    type,
  );
  const sourceParams: CodexJsonObject = {
    ...codexProjectNativeParams(message.method, params, () => undefined),
    jsonRpcId: message.id,
  };
  const nativeRequestRef = codexIdString(message.id);
  const requestRefs = codexProviderRefs(params, nativeRequestRef === undefined ? {} : { requestId: nativeRequestRef });
  const approval = nativePending.requestType === 'approval'
    ? {
        itemId: parseAgentItemId(approvalItemId(message.method, params, nativePending.providerRequestId, requestKey)),
        subject: withCodexPromptEdits(editedFields, () => approvalSubject(message.method, params)),
      }
    : null;
  if (approval && !hints.observedItemIds?.has(approval.itemId) && !codexRequestSubjectApproval(message.method, params)) {
    classifyCodexApprovalItem(message.method, params, hints);
  }
  const command = withCodexPromptEdits(editedFields, () => message.method === COMMAND_APPROVAL_METHOD ? codexCommandPreview(params) : {});
  const fit = withCodexPromptEdits(editedFields, () => {
    const prompt = boundCodexText(requestPrompt(message.method, params, context, command),
      { maxLength: AGENT_PROTOCOL_TEXT_MAX_LENGTH, canonical: false })!;
    if (prompt.truncated) codexPromptFieldEdited('prompt');
    const base = { requestId: parseAgentRequestId(requestKey), prompt };
    const projected: CodexRequestDraft = approval ? {
      ...base,
      requestKind: 'approval',
      subject: { kind: approval.subject.kind, title: approval.subject.title, itemId: approval.itemId,
        ...(approval.subject.description ? { description: approval.subject.description } : {}) },
      options: (details.approval?.options ?? []).map(({ option }) => option),
    } : { ...base, requestKind: 'elicitation', fields: details.fields ?? [] };
    const budget = codexRequestDisplayBudget(context, requestRefs);
    return type === 'mcp_elicitation' && projected.requestKind === 'elicitation'
      ? fitCodexMcpForm(projected, budget, nativeContext)
      : { ...boundCodexRequestDisplay(projected, budget, nativeContext.mcpFields), mcpOverflow: undefined };
  });
  const { omitted } = fit;
  const unavailable = type === 'mcp_elicitation' && fit.request.requestKind === 'elicitation' && fit.request.fields.length === 0
    ? codexUnavailableMcpForm(requestKey, nativeContext.mcpProperties?.every((field) => !field.required) === true) : undefined;
  const request = renderCodexRequest(unavailable && fit.request.requestKind === 'elicitation'
    ? { ...fit.request, fields: [unavailable.field] } : fit.request);
  const providerRequestContext: CodexProviderRequestContext = {
    ...nativeContext,
    ...(fit.mcpOverflow === undefined ? {} : { mcpOverflow: fit.mcpOverflow }),
    ...(unavailable ? { mcpFields: unavailable.mcpFields } : {}),
  };
  const pending = { ...nativePending, providerRequestContext };
  const preview = {
    ...(command.command === undefined ? {} : { command: command.command.text }),
    ...(command.cwd === undefined ? {} : { cwd: command.cwd.text }),
    ...(details.previewUrl === undefined ? {} : { url: details.previewUrl }),
  };
  const artifact = Object.keys(preview).length === 0 ? undefined : createAgentArtifactOutput({
    descriptor: { artifactId: parseAgentArtifactId(codexLocalId('request-preview', requestKey)), kind: 'other',
      displayName: 'Codex request preview', mediaType: 'application/json' },
    source: { kind: 'bytes', bytes: Buffer.from(JSON.stringify(preview)) },
    delivery: 'required_before_reference',
  });
  const markRefs = codexProviderRefs({}, { requestId: request.requestId });
  return {
    terminal: 'waiting_for_request',
    pendingRequest: pending,
    ...(artifact === undefined ? {} : { artifact }),
    events: [
      ...patchTail,
      ...(approval && !hints.observedItemIds?.has(approval.itemId)
        ? [createCodexRuntimeEvent(context, message.method, sourceParams, {
            type: 'item.started',
            providerRefs: codexProviderRefs(params),
            payload: {
              itemId: approval.itemId,
              itemKind: approval.subject.itemKind,
              status: 'pending',
              title: approval.subject.title.text,
            },
          })]
        : []),
      ...(artifact === undefined ? [] : [createCodexRuntimeEvent(context, message.method, {}, {
        type: 'artifact.referenced', providerRefs: markRefs, payload: { artifact: artifact.candidate.descriptor },
      })]),
      ...codexRequestDisplayWarnings(request.requestId, editedFields).map((warning) => createCodexRuntimeEvent(context, message.method, {}, {
        type: 'runtime.warning', providerRefs: markRefs,
        payload: { code: 'codex_request_display_changed', message: warning, context: { operation: message.method, component: 'codex_app_server' } },
      })),
      ...[
        ...(details.approval?.unread ? [{
          code: 'codex_approval_decisions_unread',
          message: 'Codex listed its decisions in a shape the provider cannot read; the decisions Codex documents for this prompt are offered.',
        }] : []),
        ...(details.approval?.withheld ? [{
          code: 'codex_approval_options_limited',
          message: `Codex offered ${details.approval.options.length} decisions and ${details.approval.withheld} more.`,
        }] : []),
        ...(omitted + (details.omitted ?? 0) > 0 ? [{
          code: 'codex_request_choices_limited',
          message: `Codex requested the displayed fields and choices and ${omitted + (details.omitted ?? 0)} more.`,
        }] : []),
        ...(details.sharedIds ? [{
          code: 'codex_request_question_ids_shared',
          message: 'Codex asked questions that share an id; each is asked, and Codex receives the answer to the last of them, as with its own client.',
        }] : []),
      ].map(({ code, message: warning }) => createCodexRuntimeEvent(context, message.method, sourceParams, {
        type: 'runtime.warning',
        providerRefs: markRefs,
        payload: { code, message: warning, context: { operation: message.method, component: 'codex_app_server' } },
      })),
      createCodexRuntimeEvent(context, message.method, sourceParams, {
        type: 'request.opened',
        providerRefs: requestRefs,
        payload: { request },
      }, publishedRequestContext(providerRequestContext)),
      createCodexRuntimeEvent(context, message.method, sourceParams, {
        type: 'turn.state_changed',
        providerRefs: requestRefs,
        payload: {
          state: 'waiting_for_request',
          requestId: pending.requestKey,
          message: 'Codex is waiting for a response.',
        },
      }),
    ],
  };
}

export function mapCodexRequestResolved(
  method: string,
  params: CodexJsonObject,
  context: CodexRuntimeMappingContext,
  resolvedRequestKey?: string,
): CodexMappedMessage | null {
  if (method !== 'serverRequest/resolved') return null;
  const providerRequestId = codexJsonRpcIdKey(params.requestId);
  if (!providerRequestId || !resolvedRequestKey) return { events: [] };
  return {
    resolvedProviderRequestId: providerRequestId,
    events: [createCodexRuntimeEvent(context, method, params, {
      type: 'request.unavailable',
      providerRefs: codexProviderRefs(params),
      payload: { requestId: resolvedRequestKey, reason: 'withdrawn' },
    })],
  };
}
