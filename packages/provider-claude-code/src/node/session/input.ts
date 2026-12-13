// ------------------------------------------------------------------------------------------------
//                input.ts - Turn input parts as Claude Code user content (text and images, C6)
// ------------------------------------------------------------------------------------------------
// Local image files are read and verified by provider-kit and sent as Anthropic base64 image blocks.

import { randomUUID } from 'node:crypto';

import type { AgentTurnInputPart } from '@agen-ai/agent-protocol';
import { verifyProviderLocalImageInput } from '@agen-ai/provider-kit/node';

import { claudeCodeInputCapability } from '../../capabilityValues.js';
import type { ClaudeCodeUserMessage } from '../sdk/contracts.js';

/**
 * Input a member entered (a turn's prompt, steering): the SDK requires a host to stamp keyboard input human, or its strict human-input
 * checks treat it as unattributed. The protocol carries no other author for these; input the provider composes stays unattributed.
 */
export const CLAUDE_CODE_MEMBER_INPUT = Object.freeze({ origin: Object.freeze({ kind: 'human' as const }) });

export async function claudeCodeUserMessage(parts: readonly AgentTurnInputPart[], signal?: AbortSignal,
  extra: Partial<ClaudeCodeUserMessage> = {}): Promise<ClaudeCodeUserMessage> {
  const verified = await verifyProviderLocalImageInput({ parts, capability: claudeCodeInputCapability(), ...(signal ? { signal } : {}) });
  try {
    const content = verified.parts.map((part) => part.type === 'text'
      ? { type: 'text' as const, text: part.text }
      : { type: 'image' as const, source: { type: 'base64' as const, media_type: part.mediaType, data: part.data.toString('base64') } });
    return {
      type: 'user', uuid: randomUUID() as ClaudeCodeUserMessage['uuid'], session_id: '', parent_tool_use_id: null,
      message: { role: 'user', content },
      ...extra,
    } as ClaudeCodeUserMessage;
  } finally {
    verified.dispose();
  }
}
