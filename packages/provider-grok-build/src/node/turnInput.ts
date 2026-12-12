// ------------------------------------------------------------------------------------------------
//                turnInput.ts - Member turn input as Grok's ACP prompt: text, images and content references
// ------------------------------------------------------------------------------------------------

import { verifyProviderLocalImageInput } from '@agen-ai/provider-kit/node';
import type { ProviderRunTurnContext } from '@agen-ai/provider-kit';
import type { GrokBuildAcpAttestation } from './acpLifecycle.js';
import type { GrokBuildEnvironmentObservation } from './environment/observation.js';
import { GROK_BUILD_TURN_PROMPT_MAX_BYTES } from './constants.js';
import { grokBuildRunInputCapability } from '../inputCapability.js';
import { GrokBuildTurnExecutionError } from './turnErrors.js';

/** ACP prompt content: text, and images when the session's Grok advertised image prompts. */
export type GrokBuildPromptBlock =
  | Readonly<{ type: 'text'; text: string }>
  | Readonly<{ type: 'image'; mimeType: string; data: string }>;

export interface GrokBuildMappedTurnInput {
  /** The prompt's text as Grok reads it for a leading command. */
  readonly text: string;
  readonly prompt: readonly GrokBuildPromptBlock[];
  readonly revalidate: () => Promise<void>;
}

/** A member's own slash command or skill reaches Grok unchanged; Grok's parser and permissions decide. */
type GrokBuildInput = Pick<ProviderRunTurnContext, 'parts' | 'summary' | 'signal'>;

export function validateGrokBuildTurnInput(input: GrokBuildInput): string {
  const references = input.parts.filter((part) => part.type === 'content_reference');
  const hasImages = input.parts.some((part) => part.type === 'image');
  if (references.length > 1) throw new GrokBuildTurnExecutionError('grok_build_environment_reference_capacity');
  if (references.length && hasImages) throw new GrokBuildTurnExecutionError('grok_build_image_content_reference_unsupported');
  const text = input.parts.filter((part) => part.type === 'text').map((part) => part.text).join('\n')
    || (references.length || hasImages ? '' : input.summary ?? '');
  if ((!text && !references.length && !hasImages) || text.includes('\0')
    || Buffer.byteLength(text, 'utf8') > GROK_BUILD_TURN_PROMPT_MAX_BYTES) {
    throw new GrokBuildTurnExecutionError('grok_build_turn_prompt_invalid');
  }
  return text;
}

async function mapGrokBuildImagePrompt(
  input: GrokBuildInput,
  attestation: Pick<GrokBuildAcpAttestation, 'imageInput'>,
): Promise<readonly GrokBuildPromptBlock[]> {
  if (!attestation.imageInput) throw new GrokBuildTurnExecutionError('grok_build_image_input_unadvertised');
  const verified = await verifyProviderLocalImageInput({
    parts: input.parts,
    capability: grokBuildRunInputCapability(),
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  });
  try {
    return Object.freeze(verified.parts.map((part): GrokBuildPromptBlock => part.type === 'text'
      ? Object.freeze({ type: 'text', text: part.text })
      : Object.freeze({ type: 'image', mimeType: part.mediaType, data: part.data.toString('base64') })));
  } finally {
    verified.dispose();
  }
}

export async function mapGrokBuildTurnInput(
  input: GrokBuildInput,
  environment: GrokBuildEnvironmentObservation,
  attestation: Pick<GrokBuildAcpAttestation, 'imageInput'>,
): Promise<GrokBuildMappedTurnInput> {
  const text = validateGrokBuildTurnInput(input);
  const signal = input.signal ?? new AbortController().signal;
  const references = input.parts.filter((part) => part.type === 'content_reference');
  const prompt = input.parts.some((part) => part.type === 'image')
    ? await mapGrokBuildImagePrompt(input, attestation)
    : null;
  const resolved = await environment.resolveReferences(references, signal);
  if (!references.length) {
    return Object.freeze({ text, prompt: prompt ?? Object.freeze([Object.freeze({ type: 'text', text })]), revalidate: resolved.revalidate });
  }
  const command = resolved.nativeCommand;
  if (!command || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}:[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(command.name)) {
    throw new GrokBuildTurnExecutionError('grok_build_content_reference_resolution_mismatch');
  }
  const args = [command.arguments, text].filter(Boolean).join(' ');
  if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}@`$]/u.test(args) || args.trimStart().startsWith('/')) {
    throw new GrokBuildTurnExecutionError('grok_build_content_reference_arguments_invalid');
  }
  const commandPrompt = `/${command.name}${args ? ` ${args}` : ''}`;
  if (Buffer.byteLength(commandPrompt, 'utf8') > GROK_BUILD_TURN_PROMPT_MAX_BYTES) throw new GrokBuildTurnExecutionError('grok_build_turn_prompt_invalid');
  return Object.freeze({
    text: commandPrompt,
    prompt: Object.freeze([Object.freeze({ type: 'text', text: commandPrompt })]),
    revalidate: resolved.revalidate,
  });
}
