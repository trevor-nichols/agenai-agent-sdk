// ------------------------------------------------------------------------------------------------
//                requestIdentity.ts - OpenCode's own session and request ids on a request's outputs - Dependencies: none
// ------------------------------------------------------------------------------------------------

import { createAgentProviderEvidence, type AgentProviderOutput } from '@agen-ai/agent-runtime';

import { openCodeEventOutput } from './fittedPositions.js';
import type { OpenCodeDisplay } from './displayText.js';
import { openCodeSessionContext, type OpenCodeTurnContext } from './events/types.js';
import { openCodeRequestMark, type OpenCodeRequestChange } from './requests/displayMark.js';
import { openCodeRequestOpenedOutputs, openCodeRequestWithdrawnOutputs, type OpenCodePendingRequest } from './requests/types.js';

/** A request's outputs name the OpenCode session that asked as their conversation, whether or not the provider placed it. */
function asking(context: OpenCodeTurnContext, pending: OpenCodePendingRequest): OpenCodeTurnContext {
  return openCodeSessionContext(context, pending.sessionId);
}

/** `request.opened` and the wait it starts, with OpenCode's session and request ids in their references and the request's evidence. */
export function openCodeRequestOpened(input: Parameters<typeof openCodeRequestOpenedOutputs>[0] & {
  readonly changes: readonly OpenCodeRequestChange[];
}): readonly AgentProviderOutput[] {
  const { pending, occurredAt, request, toolCallId, changes } = input;
  const context = asking(input.context, pending);
  const evidence = createAgentProviderEvidence({ category: 'provider_request', source: pending.kind === 'permission' ? 'permission.asked' : 'form.created',
    data: { sessionID: pending.sessionId, requestID: pending.nativeId } });
  const opened = openCodeRequestOpenedOutputs({ ...input, context }).map((output) =>
    output.kind === 'event' && output.event.type === 'request.opened'
      ? openCodeEventOutput(output.event, { evidence, ...(output.requestContext === undefined ? {} : { requestContext: output.requestContext }) })
      : output);
  return [...openCodeRequestMark({ context, occurredAt, request, nativeId: pending.nativeId, callId: toolCallId, changes }), ...opened];
}

export function openCodeRequestWithdrawn(context: OpenCodeTurnContext, occurredAt: string, pending: OpenCodePendingRequest): readonly AgentProviderOutput[] {
  return openCodeRequestWithdrawnOutputs({ context: asking(context, pending), occurredAt, pending });
}

/** A request's outputs through the publication, its references OpenCode's own ids, verbatim. */
export function publishOpenCodeRequestOutput(display: OpenCodeDisplay, output: AgentProviderOutput): AgentProviderOutput {
  return display.publishOutput(output);
}
