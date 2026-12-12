// ------------------------------------------------------------------------------------------------
//                localFileImages.ts - Provider-local turn image input verification
// ------------------------------------------------------------------------------------------------

import type { AgentOperationInputCapability, AgentTurnInputPart } from '@agen-ai/agent-protocol';

import { fail, type VerifiedProviderInput, type VerifiedProviderInputPart } from './localImageContracts.js';
import {
  assertNotAborted,
  assertSameIdentity,
  verifyFile,
  type VerifiedFileIdentity,
} from './verifyLocalImageFile.js';

export { PROVIDER_LOCAL_IMAGE_ERROR_CODES, ProviderLocalImageError } from './localImageContracts.js';
export type { ProviderLocalImageErrorCode, VerifiedProviderInput, VerifiedProviderInputPart } from './localImageContracts.js';

interface VerifiedImageRecord {
  readonly expectedPart: Extract<AgentTurnInputPart, { type: "image" }>;
  readonly identity: VerifiedFileIdentity;
}

function revalidationPart(
  part: Extract<VerifiedProviderInputPart, { type: "image" }>,
): Extract<AgentTurnInputPart, { type: "image" }> {
  return Object.freeze({
    type: "image" as const,
    source: Object.freeze({
      type: "local_file" as const,
      path: part.path,
      mediaType: part.mediaType,
      byteSize: part.byteSize,
      widthPixels: part.widthPixels,
      heightPixels: part.heightPixels,
      sha256: part.sha256,
    }),
  });
}

// ------------------------------------------------------------------------------------------------
//                Operation Verification
// ------------------------------------------------------------------------------------------------

export async function verifyProviderLocalImageInput(input: {
  readonly parts: readonly AgentTurnInputPart[];
  readonly capability: AgentOperationInputCapability;
  readonly signal?: AbortSignal;
}): Promise<VerifiedProviderInput> {
  const images = input.parts.filter((part) => part.type === "image");
  if (images.length === 0) {
    return Object.freeze({
      parts: Object.freeze(
        input.parts.map((part) => {
          if (part.type !== "text") {
            return fail("provider_image_input_unsupported");
          }
          return Object.freeze({ type: "text" as const, text: part.text });
        }),
      ),
      imageCount: 0,
      totalImageBytes: 0,
      revalidate: async () => undefined,
      dispose: () => undefined,
    });
  }
  if (input.capability.images.kind !== "supported") {
    fail("provider_image_input_unsupported");
  }
  const capability = input.capability.images;
  if (!capability.sourceKinds.includes("local_file")) {
    fail("provider_image_source_unsupported");
  }
  if (images.length > capability.maxImages) fail("provider_image_count_exceeded");
  if (
    !input.parts.some((part) => part.type === "text" && part.text.trim().length > 0) &&
    !capability.supportsImageOnly
  ) {
    fail("provider_image_only_unsupported");
  }

  let totalImageBytes = 0;
  for (const image of images) {
    if (image.source.type !== "local_file") {
      fail("provider_image_source_unsupported");
    }
    if (!capability.mediaTypes.includes(image.source.mediaType)) {
      fail("provider_image_media_type_unsupported");
    }
    if (image.source.byteSize > capability.maxBytesPerImage) {
      fail("provider_image_bytes_exceeded");
    }
    totalImageBytes += image.source.byteSize;
    if (totalImageBytes > capability.maxTotalBytes) {
      fail("provider_image_total_bytes_exceeded");
    }
    if (
      image.source.widthPixels > capability.maxWidthPixels ||
      image.source.heightPixels > capability.maxHeightPixels
    ) {
      fail("provider_image_dimensions_exceeded");
    }
    if (
      image.source.widthPixels * image.source.heightPixels >
      capability.maxPixelsPerImage
    ) {
      fail("provider_image_pixels_exceeded");
    }
  }

  const verifiedParts: VerifiedProviderInputPart[] = [];
  const verifiedImages: VerifiedImageRecord[] = [];
  try {
    for (const part of input.parts) {
      assertNotAborted(input.signal);
      if (part.type === "text") {
        verifiedParts.push(Object.freeze({ type: "text", text: part.text }));
        continue;
      }
      if (part.type !== "image") fail("provider_image_input_unsupported");
      const verified = await verifyFile({ part, signal: input.signal });
      verifiedParts.push(verified.part);
      verifiedImages.push(
        Object.freeze({
          expectedPart: revalidationPart(verified.part),
          identity: verified.identity,
        }),
      );
    }
  } catch (error) {
    for (const part of verifiedParts) {
      if (part.type === "image") part.data.fill(0);
    }
    throw error;
  }

  let disposed = false;
  return Object.freeze({
    parts: Object.freeze(verifiedParts),
    imageCount: images.length,
    totalImageBytes,
    revalidate: async () => {
      if (disposed) fail("provider_image_file_changed");
      assertNotAborted(input.signal);
      for (const image of verifiedImages) {
        const current = await verifyFile({
          part: image.expectedPart,
          signal: input.signal,
        });
        try {
          assertSameIdentity(image.identity, current.identity);
        } finally {
          current.part.data.fill(0);
        }
      }
    },
    dispose: () => {
      if (disposed) return;
      disposed = true;
      for (const part of verifiedParts) {
        if (part.type === "image") part.data.fill(0);
      }
    },
  });
}
