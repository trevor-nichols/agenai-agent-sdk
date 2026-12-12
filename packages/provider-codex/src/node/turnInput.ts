// ------------------------------------------------------------------------------------------------
//                turnInput.ts - Ordered Codex text, image and native skill inputs
// ------------------------------------------------------------------------------------------------

import type {
  AgentOperationInputCapability,
  AgentContentReferenceInputPart,
  AgentTurnInputContent,
} from "@agen-ai/agent-protocol";

import {
  verifyProviderLocalImageInput,
  type VerifiedProviderInput,
} from '@agen-ai/provider-kit/node';
import type { CodexJsonObject } from "./protocol.js";
import type { CodexResolvedReferences } from './environment/observation.js';

// ------------------------------------------------------------------------------------------------
//                Native Mapping
// ------------------------------------------------------------------------------------------------

export interface CodexMappedTurnInput {
  readonly input: readonly CodexJsonObject[];
  readonly verified: VerifiedProviderInput;
}

export type CodexReferenceResolution =
  | Readonly<{ kind: 'unsupported' }>
  | Readonly<{ kind: 'supported'; resolve: (references: readonly AgentContentReferenceInputPart[], signal: AbortSignal) => Promise<CodexResolvedReferences> }>;

export async function mapCodexTurnInput(input: {
  readonly content: AgentTurnInputContent;
  readonly capability: AgentOperationInputCapability;
  readonly references: CodexReferenceResolution;
  readonly signal?: AbortSignal;
}): Promise<CodexMappedTurnInput> {
  const references = input.content.parts.filter((part) => part.type === 'content_reference');
  if (references.length && (input.references.kind === 'unsupported' || input.capability.contentReferences.kind === 'unsupported')) {
    throw new Error('codex_content_reference_unsupported');
  }
  const verified = await verifyProviderLocalImageInput({
    parts: input.content.parts.filter((part) => part.type !== 'content_reference'),
    capability: input.capability,
    signal: input.signal,
  });
  try {
    if (references.length && input.references.kind === 'supported') {
      const signal = input.signal ?? new AbortController().signal;
      const resolved = await input.references.resolve(references, signal);
      if (resolved.input.length !== references.length) throw new Error('codex_content_reference_resolution_mismatch');
      let referenceIndex = 0;
      let contentIndex = 0;
      const nativeInput = input.content.parts.flatMap((part): readonly CodexJsonObject[] => {
        if (part.type === 'content_reference') return resolved.input[referenceIndex++]!;
        const value = verified.parts[contentIndex++]!;
        return [value.type === 'text' ? { type: 'text', text: value.text } : { type: 'localImage', path: value.path }];
      });
      return Object.freeze({ input: Object.freeze(nativeInput), verified: Object.freeze({
        ...verified,
        async revalidate() { await verified.revalidate(); await resolved.revalidate(); },
      }) });
    }
    const hasImages = verified.imageCount > 0;
    const nativeInput: CodexJsonObject[] = hasImages
      ? verified.parts.map((part): CodexJsonObject => {
          if (part.type === "text") return { type: "text", text: part.text };
          return { type: "localImage", path: part.path };
        })
      : [
          {
            type: "text",
            text:
              verified.parts
                .filter((part) => part.type === "text")
                .map((part) => part.text)
                .join("\n") || input.content.summary || "",
          },
        ];
    return Object.freeze({ input: Object.freeze(nativeInput), verified });
  } catch (error) {
    verified.dispose();
    throw error;
  }
}
