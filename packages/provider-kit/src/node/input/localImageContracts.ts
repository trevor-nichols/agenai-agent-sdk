// ------------------------------------------------------------------------------------------------
//                localImageContracts.ts - Verified local image input contracts
// ------------------------------------------------------------------------------------------------

import type { AgentImageInputMediaType } from '@agen-ai/agent-protocol';

// ------------------------------------------------------------------------------------------------
//                Contracts
// ------------------------------------------------------------------------------------------------

export const PROVIDER_LOCAL_IMAGE_ERROR_CODES = Object.freeze([
  "provider_image_input_unsupported",
  "provider_image_source_unsupported",
  "provider_image_media_type_unsupported",
  "provider_image_count_exceeded",
  "provider_image_bytes_exceeded",
  "provider_image_total_bytes_exceeded",
  "provider_image_dimensions_exceeded",
  "provider_image_pixels_exceeded",
  "provider_image_only_unsupported",
  "provider_image_path_invalid",
  "provider_image_file_unsafe",
  "provider_image_file_changed",
  "provider_image_integrity_mismatch",
  "provider_image_content_invalid",
  "provider_image_verification_aborted",
] as const);

export type ProviderLocalImageErrorCode =
  (typeof PROVIDER_LOCAL_IMAGE_ERROR_CODES)[number];

export class ProviderLocalImageError extends Error {
  constructor(readonly reasonCode: ProviderLocalImageErrorCode) {
    super("Provider image input verification failed.");
    this.name = "ProviderLocalImageError";
  }
}

export type VerifiedProviderInputPart =
  | Readonly<{ type: "text"; text: string }>
  | Readonly<{
      type: "image";
      path: string;
      mediaType: AgentImageInputMediaType;
      byteSize: number;
      widthPixels: number;
      heightPixels: number;
      sha256: string;
      data: Buffer;
    }>;

export interface VerifiedProviderInput {
  readonly parts: readonly VerifiedProviderInputPart[];
  readonly imageCount: number;
  readonly totalImageBytes: number;
  revalidate(): Promise<void>;
  dispose(): void;
}

export function fail(reasonCode: ProviderLocalImageErrorCode): never {
  throw new ProviderLocalImageError(reasonCode);
}
