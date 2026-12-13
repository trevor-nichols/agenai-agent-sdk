// ------------------------------------------------------------------------------------------------
//                mapperContent.ts - Bounded ACP assistant and reasoning stream mapping
// ------------------------------------------------------------------------------------------------

import { grokBuildBlockText } from './nativeShape.js';
import { chunkAgentCanonicalText } from '@agen-ai/agent-runtime';

import {
  createGrokBuildRuntimeEvent,
  grokBuildLocalId,
  grokBuildProviderRefs,
  grokBuildPublishedReference,
} from './mapperEvent.js';
import { grokBuildIdentifier } from './mapperPayloads.js';
import { displayText } from './displayText.js';
import { grokBuildReferenceId, splitGrokBuildCredentialText } from './credentials.js';
import {
  GrokBuildTurnMappingError,
  type GrokBuildContentState,
  type GrokBuildMappedUpdate,
  type GrokBuildTurnMappingContext,
  type GrokBuildTurnMappingState,
} from './mapperTypes.js';

// ------------------------------------------------------------------------------------------------
//                Stream Lifecycle
// ------------------------------------------------------------------------------------------------

function contentState(input: {
  readonly state: GrokBuildTurnMappingState;
  readonly kind: GrokBuildContentState['kind'];
  readonly messageId: string;
}): GrokBuildContentState {
  const key = `${input.kind}:${input.messageId}`;
  const existing = input.state.contents.get(key);
  if (existing) return existing;
  const created: GrokBuildContentState = {
    providerMessageId: input.messageId,
    itemId: grokBuildLocalId(input.kind, grokBuildReferenceId('tool', input.messageId)),
    kind: input.kind,
    started: false,
    completed: false,
    retainedCredentialPrefix: '',
  };
  input.state.contents.set(key, created);
  return created;
}

function title(kind: GrokBuildContentState['kind']): string {
  return kind === 'text' ? 'Grok Build response' : 'Reasoning summary';
}

export function mapGrokBuildContentUpdate(input: {
  readonly update: Readonly<Record<string, unknown>>;
  readonly context: GrokBuildTurnMappingContext;
  readonly state: GrokBuildTurnMappingState;
  readonly occurredAt: string;
  readonly method: string;
}): GrokBuildMappedUpdate {
  const kind = input.update.sessionUpdate === 'agent_message_chunk' ? 'text'
    : input.update.sessionUpdate === 'agent_thought_chunk' ? 'reasoning'
      : null;
  if (!kind) throw new GrokBuildTurnMappingError('grok_build_content_update_unsupported');
  const messageId = input.update.messageId === undefined || input.update.messageId === null
    ? `${kind}-primary`
    : grokBuildIdentifier(input.update.messageId, 'grok_build_message_id_invalid');
  const content = contentState({ state: input.state, kind, messageId });
  if (content.completed || input.state.terminal) return { events: [] };
  // Grok may stream non-text blocks (images, resources); only text reaches the transcript.
  const text = grokBuildBlockText(input.update.content);
  if (!text) return { events: [] };
  const [safe, retained] = splitGrokBuildCredentialText(content.retainedCredentialPrefix + text);
  content.retainedCredentialPrefix = retained;
  const delta = safe ? displayText(safe, 'delta') ?? '' : '';
  if (!delta && !retained) return { events: [] };
  const { itemId } = content;
  const providerRefs = grokBuildProviderRefs(input.context, messageId);
  const source = {
    method: input.method,
    payload: { sessionUpdate: input.update.sessionUpdate, messageId: grokBuildPublishedReference('tool', messageId) },
  };
  const events = [];
  if (!content.started) {
    content.started = true;
    events.push(createGrokBuildRuntimeEvent(input.context, input.occurredAt, source, {
      type: 'item.started',
      providerRefs,
      payload: {
        itemId,
        itemKind: kind === 'text' ? 'assistant_message' : 'reasoning',
        status: 'in_progress',
        title: title(kind),
      },
    }));
  }
  for (const chunk of chunkAgentCanonicalText(delta)) {
    events.push(createGrokBuildRuntimeEvent(input.context, input.occurredAt, source, {
      type: 'content.delta',
      providerRefs,
      payload: {
        itemId,
        streamKind: kind === 'text' ? 'assistant_text' : 'reasoning_summary',
        delta: chunk,
      },
    }));
  }
  return { events };
}

export function completeGrokBuildContent(input: {
  readonly context: GrokBuildTurnMappingContext;
  readonly state: GrokBuildTurnMappingState;
  readonly occurredAt: string;
  readonly status: 'completed' | 'failed' | 'canceled';
}) {
  return [...input.state.contents.values()].flatMap((content) => {
    if (content.completed || !content.started) return [];
    content.completed = true;
    const { itemId } = content;
    const providerRefs = grokBuildProviderRefs(input.context, content.providerMessageId);
    const pending = chunkAgentCanonicalText(content.retainedCredentialPrefix
      ? displayText(content.retainedCredentialPrefix, 'delta') ?? '' : '').map((delta) =>
      createGrokBuildRuntimeEvent(input.context, input.occurredAt, null, {
        type: 'content.delta', providerRefs, payload: { itemId, delta,
          streamKind: content.kind === 'text' ? 'assistant_text' : 'reasoning_summary' },
      }));
    content.retainedCredentialPrefix = '';
    return [...pending, createGrokBuildRuntimeEvent(input.context, input.occurredAt, null, {
      type: 'item.completed',
      providerRefs,
      payload: {
        itemId,
        itemKind: content.kind === 'text' ? 'assistant_message' : 'reasoning',
        status: input.status,
        title: title(content.kind),
      },
    })];
  });
}
