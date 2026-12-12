// ------------------------------------------------------------------------------------------------
//                gif.ts - Complete GIF block and frame traversal - Dependencies: shared bounds
// ------------------------------------------------------------------------------------------------

import type { InspectedRasterContainer } from "./contracts.js";
import {
  checkedEnd,
  fail,
  frozenInspection,
  positiveDimensions,
} from "./shared.js";

// ------------------------------------------------------------------------------------------------
//                Table And Sub-Block Traversal
// ------------------------------------------------------------------------------------------------

function skipGifColorTable(data: Buffer, offset: number, packedFields: number): number {
  if ((packedFields & 0x80) === 0) return offset;
  return checkedEnd(offset, (1 << ((packedFields & 0x07) + 1)) * 3, data.byteLength);
}

function skipGifSubBlocks(data: Buffer, initialOffset: number): number {
  let offset = initialOffset;
  while (offset < data.byteLength) {
    const blockBytes = data[offset]!;
    offset += 1;
    if (blockBytes === 0) return offset;
    offset = checkedEnd(offset, blockBytes, data.byteLength);
  }
  return fail();
}

function skipGifExtension(data: Buffer, offset: number, headerBytes: number): number {
  if (data[offset] !== headerBytes) return fail();
  return skipGifSubBlocks(data, checkedEnd(offset + 1, headerBytes, data.byteLength));
}

// ------------------------------------------------------------------------------------------------
//                Complete Container Traversal
// ------------------------------------------------------------------------------------------------

export function inspectGif(data: Buffer): InspectedRasterContainer {
  if (data.byteLength < 14) return fail();
  const signature = data.toString("ascii", 0, 6);
  if (signature !== "GIF87a" && signature !== "GIF89a") return fail();
  const widthPixels = data.readUInt16LE(6);
  const heightPixels = data.readUInt16LE(8);
  positiveDimensions(widthPixels, heightPixels);
  let offset = skipGifColorTable(data, 13, data[10]!);
  let frameCount = 0;
  let hasLoopExtension = false;

  while (offset < data.byteLength) {
    const blockType = data[offset]!;
    offset += 1;
    if (blockType === 0x3b) {
      if (offset !== data.byteLength || frameCount === 0) return fail();
      return frozenInspection({
        mediaType: "image/gif",
        widthPixels,
        heightPixels,
        frameCount,
        animated: frameCount > 1,
        hasAnimationMarkers: frameCount > 1 || hasLoopExtension,
      });
    }
    if (blockType === 0x2c) {
      const descriptorEnd = checkedEnd(offset, 9, data.byteLength);
      const left = data.readUInt16LE(offset);
      const top = data.readUInt16LE(offset + 2);
      const frameWidth = data.readUInt16LE(offset + 4);
      const frameHeight = data.readUInt16LE(offset + 6);
      positiveDimensions(frameWidth, frameHeight);
      if (left + frameWidth > widthPixels || top + frameHeight > heightPixels) return fail();
      offset = skipGifColorTable(data, descriptorEnd, data[offset + 8]!);
      const lzwCodeSize = data[offset];
      if (lzwCodeSize === undefined || lzwCodeSize < 2 || lzwCodeSize > 8) return fail();
      offset = skipGifSubBlocks(data, offset + 1);
      frameCount += 1;
      continue;
    }
    if (blockType !== 0x21) return fail();
    const extensionLabel = data[offset];
    offset = checkedEnd(offset, 1, data.byteLength);
    switch (extensionLabel) {
      case 0xf9:
        offset = skipGifExtension(data, offset, 4);
        break;
      case 0xfe:
        offset = skipGifSubBlocks(data, offset);
        break;
      case 0x01:
        offset = skipGifExtension(data, offset, 12);
        break;
      case 0xff: {
        if (data[offset] !== 11) return fail();
        const applicationId = data.toString("ascii", offset + 1, offset + 12);
        hasLoopExtension ||= applicationId === "NETSCAPE2.0" || applicationId === "ANIMEXTS1.0";
        offset = skipGifExtension(data, offset, 11);
        break;
      }
      default:
        return fail();
    }
  }
  return fail();
}
