// ------------------------------------------------------------------------------------------------
//                shared.ts - Raster traversal bounds and result invariants - Dependencies: contracts
// ------------------------------------------------------------------------------------------------

import {
  RasterContainerError,
  type InspectedRasterContainer,
  type RasterContainerErrorCode,
} from "./contracts.js";

// ------------------------------------------------------------------------------------------------
//                Fail-Closed Bounds And Reads
// ------------------------------------------------------------------------------------------------

export function fail(code: RasterContainerErrorCode = "invalid_container"): never {
  throw new RasterContainerError(code);
}

export function checkedEnd(offset: number, byteCount: number, limit: number): number {
  const end = offset + byteCount;
  if (!Number.isSafeInteger(end) || byteCount < 0 || end > limit) return fail();
  return end;
}

export function positiveDimensions(widthPixels: number, heightPixels: number): void {
  if (
    !Number.isSafeInteger(widthPixels)
    || widthPixels <= 0
    || !Number.isSafeInteger(heightPixels)
    || heightPixels <= 0
  ) {
    fail();
  }
}

export function readUInt24LE(data: Buffer, offset: number): number {
  checkedEnd(offset, 3, data.byteLength);
  return data[offset]! | (data[offset + 1]! << 8) | (data[offset + 2]! << 16);
}

// ------------------------------------------------------------------------------------------------
//                Canonical Inspection Result
// ------------------------------------------------------------------------------------------------

export function frozenInspection(input: InspectedRasterContainer): InspectedRasterContainer {
  positiveDimensions(input.widthPixels, input.heightPixels);
  if (!Number.isSafeInteger(input.frameCount) || input.frameCount <= 0) fail();
  if (input.animated !== (input.frameCount > 1)) fail();
  return Object.freeze(input);
}
