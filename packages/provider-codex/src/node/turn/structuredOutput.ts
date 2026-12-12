import {
  AGENT_OUTPUT_RAW_JSON_BYTES_LIMIT,
  type AgentStructuredOutputRequest,
  type AgentStructuredOutputResult,
} from '@agen-ai/agent-protocol';
import {
  createAgentStructuredOutputCandidate,
  type AgentStructuredOutputCandidate,
} from '@agen-ai/agent-runtime';

import {
  codexRecord,
  codexTurnId,
  isCodexAppServerNotification,
  type CodexAppServerInboundMessage,
} from '../protocol.js';
import { codexJsonWithoutCredentials, type CodexDisplay } from '../displayText.js';
import { CodexTurnMappingError } from './mappingError.js';

function structuredCandidate(value: unknown, display: CodexDisplay): AgentStructuredOutputCandidate {
  if (typeof value !== 'string') return { kind: 'unavailable', reason: 'invalid_json' };
  const guarded = display.withoutCredentials(value);
  if (guarded.length > AGENT_OUTPUT_RAW_JSON_BYTES_LIMIT || Buffer.byteLength(guarded, 'utf8') > AGENT_OUTPUT_RAW_JSON_BYTES_LIMIT) {
    return { kind: 'unavailable', reason: 'output_limit_exceeded' };
  }
  let decoded: unknown;
  try {
    decoded = JSON.parse(value);
  } catch {
    return { kind: 'unavailable', reason: 'invalid_json' };
  }
  return { kind: 'json_value', value: codexJsonWithoutCredentials(decoded, display) };
}

/** The final answer is selected with the credentials the provider supplied replaced, as all Codex text is published. */
export function createCodexStructuredOutputSelection(
  request: AgentStructuredOutputRequest | undefined,
  providerThreadId: string,
  display: CodexDisplay,
) {
  let candidate: AgentStructuredOutputCandidate | undefined;

  return (message: CodexAppServerInboundMessage, providerTurnId: string): AgentStructuredOutputResult | undefined => {
    if (!isCodexAppServerNotification(message)) return undefined;
    const params = codexRecord(message.params);
    if (params.threadId !== providerThreadId || codexTurnId(params) !== providerTurnId) return undefined;

    if (request && message.method === 'item/completed') {
      const item = codexRecord(params.item);
      if (item.type !== 'agentMessage' || item.phase !== 'final_answer') return undefined;
      if (candidate !== undefined) {
        throw new CodexTurnMappingError('codex_structured_output_duplicate_final');
      }
      candidate = structuredCandidate(item.text, display);
      return undefined;
    }

    if (message.method !== 'turn/completed') return undefined;
    if (!request) return { kind: 'not_requested' };
    const turn = codexRecord(params.turn);
    const status = turn.status;
    const failed = status === 'failed' || (status === 'completed' && turn.error != null);
    return createAgentStructuredOutputCandidate({
      schema: request.schema,
      candidate: status === 'completed' && !failed
        ? candidate ?? { kind: 'unavailable', reason: 'missing_output' }
        : { kind: 'unavailable', reason: failed ? 'provider_error' : 'incomplete' },
    });
  };
}
