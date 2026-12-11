// ------------------------------------------------------------------------------------------------
//                codexMapping.ts - Recorded official-shape traffic and display modes for mapper tests - Dependencies: displayText
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { parseAgentEvent, type AgentItemSnapshot } from '@agen-ai/agent-protocol';
import { createRedactingDisplayPolicy } from '@agen-ai/provider-kit/node';

import { createCodexDisplay, type CodexDisplay } from '../../src/node/displayText.js';
import { mapCodexAppServerMessage, type CodexRuntimeMappingContext } from '../../src/node/mapper.js';
import type { CodexAppServerInboundMessage } from '../../src/node/protocol.js';

export interface CodexV2Fixture {
  readonly notifications: readonly CodexAppServerInboundMessage[];
  readonly requests: readonly CodexAppServerInboundMessage[];
}

export function runtimeEventsFixture(): CodexV2Fixture {
  return JSON.parse(
    readFileSync(new URL('../../fixtures/runtime-events-v2.json', import.meta.url), 'utf8'),
  ) as CodexV2Fixture;
}

/** The display the driver builds from `displayPolicy: createRedactingDisplayPolicy()`. */
export const REDACTING_DISPLAY: CodexDisplay = createCodexDisplay(createRedactingDisplayPolicy());

export const WITHOUT_DISPLAY_POLICY = 'without a display policy';
export const WITH_REDACTING_POLICY = 'with the redacting display policy';

/** One completed native item on the context's thread, as a schema-valid canonical snapshot. */
export function completedCodexItem(
  context: CodexRuntimeMappingContext,
  type: string,
  fields: Readonly<Record<string, unknown>> = {},
): AgentItemSnapshot {
  const mapped = mapCodexAppServerMessage({
    method: 'item/completed',
    params: {
      threadId: context.providerThreadId,
      turnId: 'codex-turn',
      item: { id: `item-${type}`, type, status: 'completed', ...fields },
    },
  } as CodexAppServerInboundMessage, context);
  const event = mapped.events.find((output) => output.event.type === 'item.completed')?.event;
  assert.ok(event?.type === 'item.completed');
  assert.deepEqual(parseAgentEvent(event), event);
  assert.equal('attributes' in event.payload, false);
  return event.payload;
}
