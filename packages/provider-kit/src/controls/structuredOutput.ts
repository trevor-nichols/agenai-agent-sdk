// ------------------------------------------------------------------------------------------------
//                structuredOutput.ts - Private one-Task schema admission and native result validation
// ------------------------------------------------------------------------------------------------

import {
  AGENT_PROTOCOL_EVENT_BYTES_LIMIT, agentProtocolSerializedJsonBytes, parseAgentOutputSchema,
  type AgentEvent, type AgentStructuredOutputCapability, type AgentStructuredOutputRequest,
} from '@agen-ai/agent-protocol';
import { createAgentStructuredOutputCandidate } from '@agen-ai/agent-runtime';

import { readControlInput } from './admission.js';
import { equal } from './receiptData.js';
import { ControlError } from './types.js';

type Terminal = Extract<AgentEvent, { type: 'turn.completed' }>;
type Capability = Extract<AgentStructuredOutputCapability, { kind: 'supported' }>;
export type ControlOutputBinding = ReturnType<typeof prepareControlOutput>;

function parseRequest(input: AgentStructuredOutputRequest, { maxSchemaBytes, maxOutputBytes }: Capability,
  phase: 'prepare' | 'open' | 'send'): AgentStructuredOutputRequest {
  try {
    const { kind, schema } = readControlInput(input, ['kind', 'schema']);
    const parsed = parseAgentOutputSchema(schema, { maxOutputBytes });
    if (kind === 'json_schema' && agentProtocolSerializedJsonBytes(parsed) <= maxSchemaBytes) {
      return Object.freeze({ kind, schema: parsed });
    }
  } catch { /* Do not surface schema fragments or parser diagnostics through a control error. */ }
  throw new ControlError('invalid', phase);
}

export function prepareControlOutput(capability: AgentStructuredOutputCapability, input: AgentStructuredOutputRequest) {
  if (capability.kind !== 'supported') throw new ControlError('unsupported', 'prepare');
  const request = parseRequest(input, capability, 'prepare');
  return Object.freeze({
    scope: capability.scope,
    read: () => request,
    match(actual: AgentStructuredOutputRequest | undefined, phase: 'open' | 'send') {
      if (!actual || !equal(request, parseRequest(actual, capability, phase))) throw new ControlError('mismatch', phase);
      return request;
    },
    // Enforce the same value contract for direct driver users as the registry does on its sole reader.
    terminal(event: Terminal): Terminal {
      const { structuredOutput: result } = event.payload;
      if (result.kind === 'not_requested') throw new ControlError('incomplete', 'observe');
      if (result.kind !== 'json') return event;
      if (event.payload.outcome !== 'completed') throw new ControlError('mismatch', 'observe');
      let structuredOutput = createAgentStructuredOutputCandidate({
        schema: request.schema, maxOutputBytes: capability.maxOutputBytes, candidate: { kind: 'json_value', value: result.value },
      });
      if (structuredOutput.kind === 'unavailable' && structuredOutput.reason === 'schema_mismatch'
        && agentProtocolSerializedJsonBytes({ ...event, payload: { ...event.payload, structuredOutput } }) > AGENT_PROTOCOL_EVENT_BYTES_LIMIT) {
        structuredOutput = Object.freeze({ kind: 'unavailable', reason: 'schema_mismatch' });
      }
      return Object.freeze({ ...event, payload: Object.freeze({ ...event.payload, structuredOutput }) });
    },
  });
}

/** Snapshot before consent, but consume the launch before surfacing a refused opening or turn. */
export function captureControlOutput(binding: ControlOutputBinding | undefined,
  input: { readonly output?: AgentStructuredOutputRequest }, phase: 'open' | 'send') {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(input, 'output');
    if (descriptor ? !descriptor.enumerable || !('value' in descriptor) : 'output' in input) return new ControlError('invalid', phase);
    if (binding?.scope === (phase === 'open' ? 'session' : 'turn')) return binding.match(descriptor?.value, phase);
    if (descriptor?.value !== undefined || (binding && descriptor)) return new ControlError('unsupported', phase);
  } catch (error) {
    return error instanceof ControlError ? error : new ControlError('invalid', phase);
  }
  return undefined;
}
