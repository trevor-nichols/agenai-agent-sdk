// ------------------------------------------------------------------------------------------------
//                turnInput.ts - Turn input as OpenCode's prompt: text, inline image attachments, skills and agents
// ------------------------------------------------------------------------------------------------

import type { AgentTurnInputPart } from '@agen-ai/agent-protocol';

import { verifyProviderLocalImageInput } from '@agen-ai/provider-kit/node';

import { OPENCODE_RUN_INPUT_CAPABILITY } from '../capabilities.js';
import type { OpenCodePromptReferences, OpenCodeReferenceResolver } from './contentReferences.js';
import { OpenCodeTurnError } from './turnErrors.js';

/** OpenCode's own prompt limit for text is generous; the provider bounds what it holds in memory for one prompt. */
export const OPENCODE_TURN_PROMPT_MAX_BYTES = 1 * 1_024 * 1_024;

export interface OpenCodePrompt {
  /** The `POST /api/session/:id/prompt` body: OpenCode's `text`, `files` attachments, `skills` and `agents`. */
  readonly body: Readonly<{ text: string; files?: readonly Readonly<{ uri: string; name: string }>[] } & Partial<OpenCodePromptReferences>>;
  readonly images: number;
}

/**
 * The user's text reaches OpenCode unchanged, slash commands included; images become inline `data:` file
 * attachments in input order, after the shared local-image verifier (no symlinks, declared limits); content
 * references become the prompt's own `skills` and `agents`.
 */
export async function prepareOpenCodePrompt(input: {
  readonly parts: readonly AgentTurnInputPart[];
  readonly summary?: string;
  readonly resolveReferences: OpenCodeReferenceResolver;
  readonly signal?: AbortSignal;
}): Promise<OpenCodePrompt> {
  const references = input.parts.flatMap((part) => part.type === 'content_reference' ? [part] : []);
  const images = input.parts.filter((part) => part.type === 'image').length;
  const text = input.parts.filter((part) => part.type === 'text').map((part) => part.text).join('\n')
    || (images || references.length ? '' : input.summary ?? '');
  if ((!text && !images && !references.length) || text.includes('\0') || Buffer.byteLength(text, 'utf8') > OPENCODE_TURN_PROMPT_MAX_BYTES) {
    throw new OpenCodeTurnError('opencode_turn_prompt_invalid');
  }
  const resolved = references.length ? await input.resolveReferences(references, input.signal) : undefined;
  const attached = resolved ? { ...(resolved.skills.length ? { skills: resolved.skills } : {}), ...(resolved.agents.length ? { agents: resolved.agents } : {}) } : {};
  if (images === 0) return Object.freeze({ body: Object.freeze({ text, ...attached }), images: 0 });
  const verified = await verifyProviderLocalImageInput({
    parts: input.parts,
    capability: OPENCODE_RUN_INPUT_CAPABILITY,
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  });
  try {
    const files = verified.parts.flatMap((part) => part.type === 'image' ? [part] : [])
      .map((part, index) => Object.freeze({ uri: `data:${part.mediaType};base64,${part.data.toString('base64')}`, name: `image-${index + 1}` }));
    return Object.freeze({ body: Object.freeze({ text, files: Object.freeze(files), ...attached }), images: files.length });
  } finally {
    verified.dispose();
  }
}
