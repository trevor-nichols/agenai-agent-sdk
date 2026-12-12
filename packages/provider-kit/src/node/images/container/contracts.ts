// ------------------------------------------------------------------------------------------------
//                contracts.ts - Public raster-container contracts and failures - Dependencies: none
// ------------------------------------------------------------------------------------------------

// ------------------------------------------------------------------------------------------------
//                Media And Failure Contracts
// ------------------------------------------------------------------------------------------------

export const RASTER_CONTAINER_MEDIA_TYPES = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
] as const;

export type RasterContainerMediaType = (typeof RASTER_CONTAINER_MEDIA_TYPES)[number];

export const RASTER_CONTAINER_ERROR_CODES = [
  "empty_input",
  "unsupported_media_type",
  "invalid_container",
] as const;

export type RasterContainerErrorCode = (typeof RASTER_CONTAINER_ERROR_CODES)[number];

export class RasterContainerError extends Error {
  constructor(readonly code: RasterContainerErrorCode) {
    super("Raster container inspection failed.");
    this.name = "RasterContainerError";
  }
}

// ------------------------------------------------------------------------------------------------
//                Inspection Result
// ------------------------------------------------------------------------------------------------

export interface InspectedRasterContainer {
  readonly mediaType: RasterContainerMediaType;
  readonly widthPixels: number;
  readonly heightPixels: number;
  readonly frameCount: number;
  readonly animated: boolean;
  readonly hasAnimationMarkers: boolean;
}
