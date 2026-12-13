// ------------------------------------------------------------------------------------------------
//                jpeg.ts - Complete JPEG marker and scan traversal - Dependencies: shared bounds
// ------------------------------------------------------------------------------------------------

import type { InspectedRasterContainer } from "./contracts.js";
import {
  checkedEnd,
  fail,
  frozenInspection,
  positiveDimensions,
} from "./shared.js";

// ------------------------------------------------------------------------------------------------
//                Marker Structure
// ------------------------------------------------------------------------------------------------

const JPEG_START_OF_FRAME_MARKERS = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7,
  0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
]);

// ------------------------------------------------------------------------------------------------
//                Complete Container Traversal
// ------------------------------------------------------------------------------------------------

export function inspectJpeg(data: Buffer): InspectedRasterContainer {
  if (data.byteLength < 4 || data[0] !== 0xff || data[1] !== 0xd8) return fail();
  let offset = 2;
  let insideScan = false;
  let sawScan = false;
  let widthPixels = 0;
  let heightPixels = 0;

  while (offset < data.byteLength) {
    if (insideScan) {
      if (data[offset] !== 0xff) {
        offset += 1;
        continue;
      }
      const markerStart = offset;
      while (data[offset] === 0xff) offset += 1;
      const marker = data[offset];
      if (marker === undefined) return fail();
      offset += 1;
      if (marker === 0x00 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      offset = markerStart;
      insideScan = false;
      continue;
    }

    if (data[offset] !== 0xff) return fail();
    while (data[offset] === 0xff) offset += 1;
    const marker = data[offset];
    if (marker === undefined || marker === 0x00 || marker === 0xd8) return fail();
    offset += 1;
    if (marker === 0xd9) {
      if (offset !== data.byteLength || !sawScan || widthPixels === 0) return fail();
      return frozenInspection({
        mediaType: "image/jpeg",
        widthPixels,
        heightPixels,
        frameCount: 1,
        animated: false,
        hasAnimationMarkers: false,
      });
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    const segmentOffset = offset;
    checkedEnd(segmentOffset, 2, data.byteLength);
    const segmentBytes = data.readUInt16BE(segmentOffset);
    if (segmentBytes < 2) return fail();
    const segmentEnd = checkedEnd(segmentOffset, segmentBytes, data.byteLength);

    if (JPEG_START_OF_FRAME_MARKERS.has(marker)) {
      if (widthPixels !== 0 || segmentBytes < 11) return fail();
      const componentCount = data[segmentOffset + 7]!;
      if (componentCount === 0 || segmentBytes !== 8 + componentCount * 3) return fail();
      heightPixels = data.readUInt16BE(segmentOffset + 3);
      widthPixels = data.readUInt16BE(segmentOffset + 5);
      positiveDimensions(widthPixels, heightPixels);
    }
    offset = segmentEnd;
    if (marker === 0xda) {
      const componentCount = data[segmentOffset + 2]!;
      if (
        widthPixels === 0
        || componentCount === 0
        || componentCount > 4
        || segmentBytes !== 6 + componentCount * 2
      ) {
        return fail();
      }
      sawScan = true;
      insideScan = true;
    }
  }
  return fail();
}
