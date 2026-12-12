// ------------------------------------------------------------------------------------------------
//                inputCapability.ts - Run input support reported by the installed Grok
// ------------------------------------------------------------------------------------------------

import type { AgentOperationInputCapability } from '@agen-ai/agent-protocol';

export function grokBuildRunInputCapability(): AgentOperationInputCapability {
  return {
    text: true,
    images: {
      kind: 'supported',
      sourceKinds: ['local_file'],
      mediaTypes: ['image/png', 'image/jpeg'],
      maxImages: 6,
      maxBytesPerImage: 5 * 1_024 * 1_024,
      maxTotalBytes: 5 * 1_024 * 1_024,
      maxWidthPixels: 6_000,
      maxHeightPixels: 6_000,
      maxPixelsPerImage: 36_000_000,
      supportsImageOnly: true,
    },
    contentReferences: {
      kind: 'supported',
      maxReferences: 1,
      arguments: true,
      textFormats: { prompt: 'literal_single_line', arguments: 'literal_single_line' },
    },
  };
}

export function grokBuildInstanceInputCapability(
  declared: AgentOperationInputCapability,
  imageInput: boolean | undefined,
): AgentOperationInputCapability {
  return imageInput === true ? declared : { ...declared, images: { kind: 'unsupported' } };
}
