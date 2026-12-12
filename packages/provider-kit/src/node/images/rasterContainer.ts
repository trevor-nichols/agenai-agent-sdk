// ------------------------------------------------------------------------------------------------
//                rasterContainer.ts - Public raster-container inspection entrypoint - Dependencies: format inspectors
// ------------------------------------------------------------------------------------------------

import type { InspectedRasterContainer } from "./container/contracts.js";
import { fail } from "./container/shared.js";
import { inspectGif } from "./container/gif.js";
import { inspectJpeg } from "./container/jpeg.js";
import { inspectPng, PNG_SIGNATURE } from "./container/png.js";
import { inspectWebp } from "./container/webp.js";

// ------------------------------------------------------------------------------------------------
//                Public Contracts
// ------------------------------------------------------------------------------------------------

export {
  RASTER_CONTAINER_ERROR_CODES,
  RASTER_CONTAINER_MEDIA_TYPES,
  RasterContainerError,
} from "./container/contracts.js";
export type {
  InspectedRasterContainer,
  RasterContainerErrorCode,
  RasterContainerMediaType,
} from "./container/contracts.js";

// ------------------------------------------------------------------------------------------------
//                Format Dispatch
// ------------------------------------------------------------------------------------------------

export function inspectRasterContainer(data: Uint8Array): InspectedRasterContainer {
  if (data.byteLength === 0) return fail("empty_input");
  const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  if (bytes.byteLength >= 8 && bytes.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return inspectPng(bytes);
  }
  if (bytes.byteLength >= 2 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    return inspectJpeg(bytes);
  }
  if (
    bytes.byteLength >= 12
    && bytes.toString("ascii", 0, 4) === "RIFF"
    && bytes.toString("ascii", 8, 12) === "WEBP"
  ) {
    return inspectWebp(bytes);
  }
  if (
    bytes.byteLength >= 6
    && (bytes.toString("ascii", 0, 6) === "GIF87a"
      || bytes.toString("ascii", 0, 6) === "GIF89a")
  ) {
    return inspectGif(bytes);
  }
  return fail("unsupported_media_type");
}
