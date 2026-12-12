// ------------------------------------------------------------------------------------------------
//                mapperToolContent.ts - Grok ACP tool output as bounded canonical deltas
// ------------------------------------------------------------------------------------------------

import { grokBuildBlockText, recordGrokBuildValue } from './nativeShape.js';
import { chunkAgentCanonicalText } from '@agen-ai/agent-runtime';
import { GROK_BUILD_TURN_QUEUE_LIMITS } from './constants.js';
import { displayText } from './displayText.js';
import { grokBuildCredentialText, splitGrokBuildCredentialText } from './credentials.js';
import { createGrokBuildRuntimeEvent, grokBuildProviderRefs } from './mapperEvent.js';
import { GrokBuildTurnMappingError, type GrokBuildToolState, type GrokBuildTurnMappingContext, type GrokBuildTurnMappingState } from './mapperTypes.js';

/** ACP content replaces an earlier snapshot. Agent Protocol only represents append-only text.
 * Hold the latest snapshot until the tool settles so a non-extending replacement cannot duplicate stale text. */
export function observeGrokBuildToolOutput(state: GrokBuildTurnMappingState, tool: GrokBuildToolState, raw: unknown): void {
  if (!Array.isArray(raw)) return;
  let carry = '';
  const parts = raw.flatMap((value) => {
    const text = grokBuildBlockText(recordGrokBuildValue(value).content);
    if (text === undefined) return [];
    const [safe, retained] = splitGrokBuildCredentialText(carry + text);
    carry = retained;
    return safe ? [displayText(safe, 'tool.output') ?? ''] : [];
  });
  if (carry) parts.push(displayText(carry, 'tool.output') ?? '');
  const output = grokBuildCredentialText(parts.join(''));
  const units = state.toolOutputUnits - (tool.output?.length ?? 0) + output.length;
  if (units * 2 > GROK_BUILD_TURN_QUEUE_LIMITS.maximumBytes) {
    throw new GrokBuildTurnMappingError('grok_build_tool_snapshot_capacity_exceeded');
  }
  state.toolOutputUnits = units;
  tool.output = output;
}

export function grokBuildToolContent(input: {
  readonly tool: GrokBuildToolState;
  readonly state: GrokBuildTurnMappingState;
  readonly context: GrokBuildTurnMappingContext;
  readonly occurredAt: string;
}) {
  const { tool, context, occurredAt } = input;
  const { snapshot, observedSnapshot, toolCallId, output } = tool;
  tool.output = undefined;
  if (!output) return [];
  input.state.toolOutputUnits -= output.length;
  const streamKind = observedSnapshot.itemKind === 'command_execution' ? 'command_output'
    : observedSnapshot.itemKind === 'file_change' ? 'file_change_output' : 'unknown';
  return chunkAgentCanonicalText(output).map((delta) =>
    createGrokBuildRuntimeEvent(context, occurredAt, null, {
      type: 'content.delta', providerRefs: grokBuildProviderRefs(context, toolCallId),
      payload: { itemId: snapshot.itemId, streamKind, delta },
    }));
}
